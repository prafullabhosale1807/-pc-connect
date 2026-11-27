PC CONNECT WEB — GitHub Pages starter
=====================================

WHAT IT IS
A static browser app that uses WebRTC DataChannels for direct browser-to-browser
folder transfer. It does not upload files to GitHub or a cloud server.

CONNECTION REQUIREMENT
With no router, create a Wi-Fi hotspot on one Windows laptop and connect the
other laptop to it. This creates a local IP network; internet access is not
required for the actual transfer. Both laptops must be able to reach each other.
Some Windows hotspot/firewall configurations isolate clients or block traffic.
This app uses WebRTC host candidates only (no STUN/TURN), so it is intended for
a same-local-network connection and may fail if the hotspot blocks peer traffic.

BROWSER REQUIREMENTS
Use a recent Chrome or Microsoft Edge. Folder selection and saving use the
File System Access API and require a secure context (GitHub Pages HTTPS).
The user must grant folder permissions in the browser.

HOW TO CONNECT
1. Publish this folder to a GitHub repository and enable GitHub Pages.
2. Both laptops open the GitHub Pages URL while online at least once.
   The service worker caches the site so it may open later without internet.
3. On one laptop, turn on Windows Mobile hotspot (Settings > Network & internet
   > Mobile hotspot). Connect the second laptop to that hotspot. The hotspot
   host does not need internet sharing enabled for local transfer.
4. On the receiving laptop:
   - Open PC Connect.
   - Choose a destination folder.
   - Click Create connection offer.
   - Copy the entire offer text and send it to the sender privately.
5. On the sending laptop:
   - Paste the offer and click Create answer.
   - Copy the answer text and send it back.
6. On the receiving laptop, paste the answer and click Connect to sender.
7. Once Connected appears, sender selects a folder and clicks Send selected folder.
8. Keep both browsers open and prevent both laptops from sleeping. You can
   switch to another browser tab; the transfer status remains visible when you
   return. Use Pause/Resume from either laptop to coordinate stopping the sender.

IMPORTANT
- Manual offer/answer exchange is the signaling method. The connection strings
  contain network details; share them privately and only with the intended peer.
- This prototype has no STUN/TURN fallback, automatic discovery, resumable
  transfers after a connection drops, or independently implemented file hash
  verification. Pause/resume works only while the current peer connection stays
  open; it does not preserve a transfer across a browser restart.
- WebRTC data channels are encrypted in transit using DTLS.
- It is not guaranteed to work on every Windows hotspot, Wi-Fi adapter or
  firewall configuration. Test with a small folder first.
- Background-tab receiving is supported while the PC Connect tab and browser
  remain open, but browser/OS scheduling can still slow or suspend background
  work. It cannot continue after closing the tab/browser, shutting down, or
  allowing the laptop to sleep. Keep Windows awake during large transfers.
- Pause/Resume is coordinated between sender and receiver. It is not a
  reconnect/resume feature: if Wi-Fi or WebRTC disconnects, start a new transfer.
- 100 GB transfers may take a long time and are vulnerable to sleep, browser
  shutdown, hotspot timeout and connection loss.
- File System Access API browser support varies. Use current Chrome or Edge.
- The app is an initial prototype, not a production-grade 100 GB transfer tool.

GITHUB PAGES
1. Create a public repository named pc-connect.
2. Upload index.html, style.css, app.js, manifest.webmanifest, service-worker.js.
3. Open repository Settings > Pages.
4. Under Build and deployment, choose Deploy from a branch.
5. Select branch main and folder /(root), then Save.
6. Wait for the Pages URL to appear.

SECURITY
Only connect to people you trust. Never publish or share offer/answer strings.
The app has no account or cloud relay. The GitHub Pages site serves only static
HTML/CSS/JavaScript; file data flows through the peer-to-peer WebRTC channel.
