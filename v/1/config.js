// Which hub these screens talk to. Both keys are publishable ones, safe to ship: what a person may
// see is decided by the hub's own rules after they sign in.
// Opened from this computer it uses the local test hub; add ?live to use the real one.
window.HELM = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !new URLSearchParams(location.search).has('live')
  ? { url: 'http://127.0.0.1:59421', key: 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH', local: true }
  : { url: 'https://olcdpbnvkyatvafhbxqo.supabase.co', key: 'sb_publishable_q7iIGNbSJ--hBdWnb6-Y8g_tMk25yE6', local: false };
