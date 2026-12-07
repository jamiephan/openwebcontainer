# WebTorrent in the browser

A Vite app that shares files peer to peer with [WebTorrent](https://webtorrent.io). WebTorrent
runs in the page, not in Node: browsers can't open the UDP or TCP sockets that regular BitTorrent
peers use, so peers connect over WebRTC and find each other through WebSocket (`wss://`) trackers.
It only talks to other WebRTC peers, such as browsers running WebTorrent or desktop clients like
WebTorrent Desktop.

The app imports `webtorrent/dist/webtorrent.min.js`, the package's prebuilt browser bundle, so
Vite needs no Node polyfills.

## Try it

1. `npm install && npm run dev`, then open the preview in two browser tabs (or two browsers).
2. In the first tab, drop a file onto the box or click it to choose one. The tab seeds the file
   and shows its magnet link. Keep this tab open.
3. Copy the magnet link, paste it into the second tab and click **Download**. The progress bar
   fills as pieces arrive, and the file is shown when it's done: images, video and audio inline,
   anything else as a download link.

Peers can only find each other while the tracker can reach both of them. Networks that block
WebRTC (some corporate VPNs and strict NATs) may never connect.
