const list = document.querySelector('ol');
const form = document.querySelector('form');
const status = document.querySelector('#status');
const name = `guest-${Math.floor(Math.random() * 900 + 100)}`;

// Relative URLs, so that they also work below the path of a preview.
const events = new EventSource('events');
events.onopen = () => {
  // The server repeats the last messages after a reconnect.
  list.replaceChildren();
  status.textContent = `connected as ${name}`;
};
events.onerror = () => (status.textContent = 'reconnecting');
events.onmessage = ({ data }) => {
  const [, from, text] = /^([^:]*): ?(.*)$/s.exec(data) ?? [null, '?', data];
  const item = document.createElement('li');
  item.className = from === name ? 'mine' : from === 'bot' ? 'bot' : '';
  const author = document.createElement('small');
  author.textContent = from;
  item.append(author, text);
  list.append(item);
  item.scrollIntoView();
};

form.onsubmit = async (event) => {
  event.preventDefault();
  const text = form.text.value.trim();
  form.reset();
  if (text) await fetch('messages', { method: 'POST', body: `${name}: ${text}` });
};
