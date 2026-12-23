import './style.css'
import { animate, stagger } from 'animejs'

const cols = 10
const rows = 6
const grid = document.querySelector('.grid')
grid.style.setProperty('--cols', cols)

for (let i = 0; i < cols * rows; i++) {
  const square = document.createElement('div')
  square.className = 'square'
  square.addEventListener('click', () => ripple(i))
  grid.append(square)
}

// Each square animates with a delay based on its distance from `from` in the grid
function ripple(from = 'center') {
  animate('.square', {
    scale: [{ to: 0.2, ease: 'outSine', duration: 400 }, { to: 1, ease: 'inOutQuad', duration: 900 }],
    translateY: [{ to: -16, ease: 'outSine', duration: 400 }, { to: 0, ease: 'outElastic(1, .6)', duration: 900 }],
    backgroundColor: [{ to: '#646cff', duration: 400 }, { to: '#ff4b4b', duration: 900 }],
    delay: stagger(60, { grid: [cols, rows], from }),
  })
}

document.querySelector('#replay').addEventListener('click', () => ripple())
ripple()
