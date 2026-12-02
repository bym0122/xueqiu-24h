// Conservative serial pacing, shared by API pagination and detail repair.
// Random spacing reduces bursts; it is NOT a way to bypass access controls.
async function requestPace() {
  const ms = 1200 + Math.floor(Math.random() * 1301);
  await new Promise(resolve => setTimeout(resolve, ms));
}
module.exports = { requestPace, browserPace: requestPace.toString() };
