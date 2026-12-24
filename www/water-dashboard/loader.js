// Loads the newest water-dashboard.js on every page load. Browsers cache files in /local for a month, and this
// small file never changes, so updates to the card need no Home Assistant restart and no cache clearing.
import(`/local/water-dashboard/water-dashboard.js?t=${Date.now()}`);
