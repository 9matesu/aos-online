/*
 * aos.online runtime configuration.
 *
 * On the built-in relay (same origin) both values stay empty.
 * For a static host such as GitHub Pages, point them at the relay server:
 *
 *   window.AOS_CONFIG = {
 *     relayUrl: 'wss://relay.example.com/ws',
 *     apiBase:  'https://relay.example.com'
 *   };
 */
window.AOS_CONFIG = {
  relayUrl: '',
  apiBase: '',
  relayFallbacks: [],
  apiFallbacks: []
};
