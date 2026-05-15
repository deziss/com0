// Email deliverability scorer.
//
// Compose-time check that catches the predictable deliverability
// landmines before send: missing alt text, image-heavy bodies that
// trip Gmail's spam filter, all-caps subject lines, the "100% free
// CLICK NOW" classics. We surface a 0..100 score + a list of
// findings the dashboard renders inline as the operator types.
//
// We deliberately keep the rule list short and *explainable* — every
// finding cites the heuristic so the operator learns what to avoid
// next time. A black-box ML score would be more accurate but useless
// as a teaching tool.

import { Injectable } from '@nestjs/common';

export interface EmailFinding {
  id: string;
  severity: 'INFO' | 'WARN' | 'ERROR';
  message: string;
  // Best-effort excerpt (≤80 chars) for the inline UI.
  excerpt: string | null;
}

export interface EmailScore {
  score: number;             // 0..100, higher is better
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  findings: EmailFinding[];
  // Stats we surface alongside the score so operators see the math.
  stats: {
    bodyTextLength: number;
    bodyHtmlLength: number;
    imageCount: number;
    imageWithAltCount: number;
    linkCount: number;
    linkAnchorTextRatio: number;     // anchors with descriptive text
    capsRatio: number;               // ratio of A-Z chars in subject
  };
}

interface ScoreInput {
  subject: string;
  bodyHtml?: string | null;
  bodyText?: string | null;
}

const SPAM_PHRASES: { phrase: string; severity: 'WARN' | 'ERROR' }[] = [
  { phrase: '100% free', severity: 'ERROR' },
  { phrase: 'act now', severity: 'WARN' },
  { phrase: 'as seen on', severity: 'WARN' },
  { phrase: 'best price', severity: 'WARN' },
  { phrase: 'big bucks', severity: 'WARN' },
  { phrase: 'cash bonus', severity: 'WARN' },
  { phrase: 'click below', severity: 'WARN' },
  { phrase: 'congratulations', severity: 'WARN' },
  { phrase: 'consolidate debt', severity: 'ERROR' },
  { phrase: 'double your', severity: 'ERROR' },
  { phrase: 'earn $', severity: 'ERROR' },
  { phrase: 'extra cash', severity: 'ERROR' },
  { phrase: 'free gift', severity: 'WARN' },
  { phrase: 'guaranteed', severity: 'WARN' },
  { phrase: 'limited time', severity: 'WARN' },
  { phrase: 'lose weight', severity: 'WARN' },
  { phrase: 'no obligation', severity: 'WARN' },
  { phrase: 'risk-free', severity: 'WARN' },
  { phrase: 'urgent', severity: 'WARN' },
  { phrase: 'viagra', severity: 'ERROR' },
  { phrase: 'winner', severity: 'WARN' },
  { phrase: 'work from home', severity: 'WARN' },
];

@Injectable()
export class EmailScorerService {
  score(input: ScoreInput): EmailScore {
    const findings: EmailFinding[] = [];
    const html = input.bodyHtml ?? '';
    const text = input.bodyText ?? '';
    const subject = input.subject ?? '';

    const stats = computeStats(subject, html, text);

    // Subject-line heuristics.
    if (!subject.trim()) {
      findings.push(error('subject-empty', 'Subject line is empty.'));
    }
    if (subject.length > 100) {
      findings.push(warn('subject-long', `Subject is ${subject.length} chars; aim for 30–60 to avoid truncation in mail clients.`));
    }
    if (stats.capsRatio > 0.4 && subject.length > 6) {
      findings.push(warn('subject-caps', `Subject is ${Math.round(stats.capsRatio * 100)}% uppercase. Spam filters down-weight all-caps lines.`));
    }
    if (/[!]{2,}/.test(subject) || /[?]{2,}/.test(subject)) {
      findings.push(warn('subject-punctuation', 'Repeated punctuation (!! / ??) is a strong spam signal.'));
    }
    if (/\u{1F300}-\u{1FAFF}/u.test(subject)) {
      // Single emoji is fine; many is suspicious.
      const count = (subject.match(/\p{Extended_Pictographic}/gu) ?? []).length;
      if (count > 3) {
        findings.push(warn('subject-emoji', `${count} emoji in the subject — keep it to 0–2.`));
      }
    }

    // Body bulk + plain-text fallback.
    if (text.length === 0 && html.length > 0) {
      findings.push(error('plain-text-missing', 'No plain-text alternative — many corporate gateways quarantine HTML-only mail.'));
    }
    if (html.length > 0 && stats.bodyTextLength < stats.bodyHtmlLength * 0.05) {
      findings.push(warn('text-html-ratio', 'Plain-text version is much shorter than the HTML — supply a real fallback, not a stub.'));
    }
    if (stats.bodyTextLength + stats.bodyHtmlLength < 80) {
      findings.push(warn('body-thin', 'Body is very short — content-thin emails get filtered as bait.'));
    }

    // Image / alt-text checks.
    if (stats.imageCount > 0 && stats.imageWithAltCount < stats.imageCount) {
      findings.push(warn('alt-missing', `${stats.imageCount - stats.imageWithAltCount} of ${stats.imageCount} images are missing alt text.`));
    }
    // Heavy-image bodies tank deliverability when imgs don't load.
    const imageToTextRatio = stats.bodyTextLength === 0 ? Infinity : stats.imageCount / Math.max(1, stats.bodyTextLength / 200);
    if (imageToTextRatio > 1) {
      findings.push(warn('image-heavy', 'More than one image per ~200 chars of body text — Gmail flags this as an image-only email.'));
    }

    // Link checks.
    if (stats.linkCount > 0) {
      const desc = stats.linkAnchorTextRatio;
      if (desc < 0.6) {
        findings.push(warn('link-anchor', 'Many links use the URL itself as anchor text. "Click here" / descriptive labels read more legitimately.'));
      }
    }
    if (stats.linkCount > 30) {
      findings.push(warn('link-count', `${stats.linkCount} links is high — heavy link bodies mimic spam newsletters.`));
    }

    // Spam-phrase scan.
    const haystack = `${subject}\n${text}\n${stripHtml(html)}`.toLowerCase();
    for (const phrase of SPAM_PHRASES) {
      if (haystack.includes(phrase.phrase)) {
        findings.push({
          id: `phrase-${phrase.phrase.replace(/\W+/g, '-')}`,
          severity: phrase.severity,
          message: `Spam-trigger phrase: "${phrase.phrase}".`,
          excerpt: phrase.phrase,
        });
      }
    }

    // Score: start at 100, subtract penalties.
    let score = 100;
    for (const f of findings) {
      if (f.severity === 'ERROR') score -= 18;
      else if (f.severity === 'WARN') score -= 8;
      else score -= 2;
    }
    score = Math.max(0, Math.min(100, score));
    const grade: EmailScore['grade'] =
      score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
    return { score, grade, findings, stats };
  }
}

// ---------- Helpers --------------------------------------------------------

function error(id: string, message: string): EmailFinding {
  return { id, severity: 'ERROR', message, excerpt: null };
}

function warn(id: string, message: string): EmailFinding {
  return { id, severity: 'WARN', message, excerpt: null };
}

function computeStats(subject: string, html: string, text: string): EmailScore['stats'] {
  const stripped = stripHtml(html);
  const bodyTextLength = text.length || stripped.length;
  const bodyHtmlLength = html.length;
  const imgs = html.match(/<img\b[^>]*>/gi) ?? [];
  const imgsWithAlt = imgs.filter((tag) => /\balt\s*=\s*["'][^"']+["']/i.test(tag));
  const links = html.match(/<a\b[^>]*>([\s\S]*?)<\/a>/gi) ?? [];
  let descriptiveLinks = 0;
  for (const link of links) {
    const inner = (link.match(/>([\s\S]*?)<\/a>/i) ?? [])[1] ?? '';
    const innerText = stripHtml(inner).trim();
    // Treat as descriptive if the visible text isn't itself a URL.
    if (innerText.length > 0 && !/^https?:\/\//.test(innerText)) {
      descriptiveLinks++;
    }
  }
  const subjectLetters = subject.match(/[A-Z]/g)?.length ?? 0;
  const subjectAlpha = subject.match(/[A-Za-z]/g)?.length ?? 0;
  return {
    bodyTextLength,
    bodyHtmlLength,
    imageCount: imgs.length,
    imageWithAltCount: imgsWithAlt.length,
    linkCount: links.length,
    linkAnchorTextRatio: links.length > 0 ? descriptiveLinks / links.length : 1,
    capsRatio: subjectAlpha > 0 ? subjectLetters / subjectAlpha : 0,
  };
}

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
