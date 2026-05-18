// next-intl request config — loads the correct message catalog per request
// based on the user's locale cookie + Accept-Language header. The locale
// list is intentionally small at launch (en + es); adding a new language
// is one entry plus a new file in apps/dashboard/messages/.

import { getRequestConfig } from 'next-intl/server';

export const LOCALES = ['en', 'es'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'en';

export default getRequestConfig(async ({ requestLocale }) => {
  const requested = (await requestLocale) as Locale | undefined;
  const locale: Locale = LOCALES.includes(requested as Locale)
    ? (requested as Locale)
    : DEFAULT_LOCALE;
  return {
    locale,
    messages: (await import(`../messages/${locale}.json`)).default,
  };
});
