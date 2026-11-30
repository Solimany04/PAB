// The extension's options page. The settings themselves live in the local PAB server (they apply
// to the server and every provider), so this page forwards to the server's settings page as soon
// as the extension is connected, and waits for it otherwise.
const msg = document.getElementById("msg");

async function tryOpen() {
  const { bridgeState: s = {} } = await chrome.storage.session.get("bridgeState");
  if (s.settingsUrl) {
    location.replace(s.settingsUrl);
    return;
  }
  msg.textContent = s.connected
    ? "This PAB server is too old to show settings. Update PAB, then restart Claude Desktop."
    : "Waiting for the PAB server. Open Claude Desktop; this page continues on its own once it connects.";
  setTimeout(tryOpen, 1500);
}
tryOpen();
