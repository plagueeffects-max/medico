// Security headers. vercel.json carries the same values (keep them in sync);
// server.js reads them from here.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://checkout.razorpay.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  // https: for Google review avatars and cover-photo candidates shown in the admin
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "connect-src 'self' https://api.web3forms.com https://api.razorpay.com https://lumberjack.razorpay.com",
  // Razorpay Checkout opens https://api.razorpay.com/v1/checkout/public in a frame. Razorpay publishes no official CSP list;
  // these hosts come from its checkout.js behaviour. Confirm with one test-mode payment and the browser console.
  'frame-src https://www.google.com https://maps.google.com https://api.razorpay.com https://checkout.razorpay.com',
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': CSP,
};

module.exports = { SECURITY_HEADERS, CSP };
