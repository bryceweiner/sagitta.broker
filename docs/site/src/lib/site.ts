// Site-wide constants for docs.sagitta.broker. Chain addresses never go here: they live in @sagitta/config.

/** The docs host. Starlight's canonical URLs, the sitemap and security.txt all derive from it. */
export const SITE_URL = "https://docs.sagitta.broker";

/** The trading terminal. */
export const APP_URL = "https://sagitta.broker";

/** The public API host that every client uses. */
export const API_URL = "https://api.sagitta.broker";

/** Where security reports go. security.txt and the Security page both read this. */
export const SECURITY_EMAIL = "security@sagitta.broker";

/** The public Telegram channel. */
export const TELEGRAM_URL = "https://t.me/sagittabroker";

/** security.txt's Expires is this many days after the build. RFC 9116 asks for less than a year. */
export const SECURITY_TXT_DAYS = 180;
