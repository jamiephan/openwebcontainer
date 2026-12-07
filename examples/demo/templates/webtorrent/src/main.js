import './style.css'
// The package's main entry targets Node; this prebuilt ESM bundle is its browser build and
// needs no Node polyfills. Peers connect over WebRTC, via WebSocket (wss://) trackers.
import WebTorrent from 'webtorrent/dist/webtorrent.min.js'

const client = new WebTorrent()
client.on('error', (err) => setStatus(`Error: ${err.message}`))

const $ = (selector) => document.querySelector(selector)
const drop = $('#drop')
const progress = $('#progress')

function setStatus(text) {
  $('#status').textContent = text
}

function seed(file) {
  setStatus(`Hashing ${file.name}…`)
  client.seed(file, (torrent) => {
    $('#magnet-out').value = torrent.magnetURI
    setStatus(`Seeding ${file.name}. Keep this tab open and paste the magnet link in another tab.`)
    torrent.on('wire', () => setStatus(`Seeding ${file.name} to ${torrent.numPeers} peer(s)`))
  })
}

$('#file').addEventListener('change', (e) => e.target.files[0] && seed(e.target.files[0]))
drop.addEventListener('dragover', (e) => {
  e.preventDefault()
  drop.classList.add('over')
})
drop.addEventListener('dragleave', () => drop.classList.remove('over'))
drop.addEventListener('drop', (e) => {
  e.preventDefault()
  drop.classList.remove('over')
  if (e.dataTransfer.files[0]) seed(e.dataTransfer.files[0])
})

$('#download').addEventListener('submit', async (e) => {
  e.preventDefault()
  const magnet = $('#magnet-in').value.trim()
  if (await client.get(magnet)) return setStatus('That torrent is already in this tab.')

  setStatus('Looking for peers…')
  progress.hidden = false
  client.add(magnet, (torrent) => {
    const update = () => {
      progress.value = torrent.progress
      setStatus(
        `${torrent.name}: ${(torrent.progress * 100).toFixed(1)}% from ${torrent.numPeers} peer(s), ` +
          `${(torrent.downloadSpeed / 1024).toFixed(0)} KiB/s`,
      )
    }
    torrent.on('download', update)
    torrent.on('done', async () => {
      update()
      for (const file of torrent.files) render(file.name, await file.blob())
    })
  })
})

// Show images, video and audio inline; offer anything else as a download link
function render(name, blob) {
  const url = URL.createObjectURL(blob)
  const kind = blob.type.split('/')[0]
  let el
  if (kind === 'image') {
    el = document.createElement('img')
    el.src = url
  } else if (kind === 'video' || kind === 'audio') {
    el = document.createElement(kind)
    el.controls = true
    el.src = url
  } else {
    el = document.createElement('a')
    el.href = url
    el.download = name
    el.textContent = `Save ${name}`
  }
  $('#output').append(el)
}
