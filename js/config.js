// Public settings. Everything here is safe to ship to the browser: the
// Supabase publishable key only allows what the database's row-level security
// policies allow, and the Paddle client-side token can only open checkouts.

export const CONFIG = {
  supabaseUrl: 'https://ioiepmzelrwlvwsfjduc.supabase.co',
  supabaseKey: 'sb_publishable_xoeR4u03QMQmoWPBrnONPA_jtpAnI0p',

  // Sign-in (email link; Google too once its provider is enabled in Supabase).
  auth: true,
  google: false,
  // Private preview: the app works only for accounts listed in the
  // admin_emails table. Visitors still see the page, not the app.
  private: true,
  // Turn on once Paddle is set up: then camera and photo games need an account,
  // the first one is free and later ones need a subscription. The demo stays free.
  paywall: false,

  paddle: {
    environment: 'sandbox',     // 'sandbox' while testing, then 'production'
    token: '',                  // client-side token (starts with test_ or live_)
    prices: { monthly: '', yearly: '' },   // price IDs (pri_…)
  },
};
