// Incident postmortem generator.
//
// Given a closed incident, produce a markdown skeleton populated with
// the timeline, affected components, severity, and a structured
// "five whys" prompt the operator fills in. Saves the manual labor
// of rebuilding the timeline from Slack threads and helps standardize
// what every postmortem covers.
//
// Output is markdown, not HTML — it pastes cleanly into Notion /
// Confluence / GitHub issues / etc, which is where most teams keep
// their postmortem library.

import { Injectable, NotFoundException } from '@nestjs/common';
import { IncidentsService } from './incidents.service.js';

export interface Postmortem {
  incidentId: string;
  title: string;
  markdown: string;
  generatedAt: string;
}

@Injectable()
export class PostmortemService {
  constructor(private readonly incidents: IncidentsService) {}

  async generate(incidentId: string): Promise<Postmortem> {
    const incident = await this.incidents.get(incidentId);
    if (incident.status !== 'RESOLVED' && incident.status !== 'POSTMORTEM') {
      throw new NotFoundException(
        'incident is not yet resolved — postmortems are generated after RESOLVED',
      );
    }

    const updates = incident.updates.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const startedAt = new Date(incident.startedAt);
    const resolvedAt = incident.resolvedAt ? new Date(incident.resolvedAt) : new Date();
    const durationMin = Math.max(1, Math.round((resolvedAt.getTime() - startedAt.getTime()) / 60_000));

    const md: string[] = [];
    md.push(`# Postmortem — ${incident.title}`, '');
    md.push(`**Incident ID:** \`${incident.id}\``);
    md.push(`**Severity:** ${incident.severity}`);
    md.push(`**Affected components:** ${incident.affectedComponents.join(', ') || '_none recorded_'}`);
    md.push(`**Started:** ${startedAt.toISOString()}`);
    md.push(`**Resolved:** ${resolvedAt.toISOString()}`);
    md.push(`**Duration:** ${formatDuration(durationMin)}`);
    md.push('', '---', '');

    md.push('## Summary', '');
    md.push(incident.summary ?? '_TODO: one-paragraph summary an exec can read in 30 seconds._');
    md.push('');

    md.push('## Impact', '');
    md.push('_TODO: who was affected, how many customers, dollar impact, SLA breaches?_');
    md.push('');

    md.push('## Timeline', '');
    md.push('| Time (UTC) | Status | Update |');
    md.push('| --- | --- | --- |');
    for (const u of updates) {
      const t = new Date(u.createdAt).toISOString().replace('T', ' ').slice(0, 19);
      md.push(`| ${t} | ${u.status} | ${escapeTable(u.body)} |`);
    }
    md.push('');

    md.push('## Detection', '');
    md.push('_TODO: how did we find out? Alerting? Customer report? Manual check?_');
    md.push('');

    md.push('## Root cause', '');
    md.push('_TODO: the technical "why". Be specific — link the commit, query plan, config diff._');
    md.push('');

    md.push('## Five whys', '');
    for (let i = 1; i <= 5; i++) {
      md.push(`${i}. **Why?** _TODO_`);
    }
    md.push('');

    md.push('## What went well', '');
    md.push('_TODO: bright spots in the response. We learn from these too._');
    md.push('');

    md.push('## What went wrong', '');
    md.push('_TODO: the parts of the response that hurt — slow detection, missing runbook, etc._');
    md.push('');

    md.push('## Action items', '');
    md.push('| Owner | Action | Priority | Due | Issue |');
    md.push('| --- | --- | --- | --- | --- |');
    md.push('| _TBD_ | _TODO_ | P1 | YYYY-MM-DD | _link_ |');
    md.push('');

    md.push('## Customer-facing communication', '');
    md.push('_TODO: paste the post-incident email or status-page postmortem update here, and ' +
      'link to public discussions. The audit trail is part of the artifact._');
    md.push('');

    return {
      incidentId: incident.id,
      title: incident.title,
      markdown: md.join('\n'),
      generatedAt: new Date().toISOString(),
    };
  }
}

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

// Markdown table cells can't contain pipes or unescaped newlines.
function escapeTable(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, '<br>');
}
