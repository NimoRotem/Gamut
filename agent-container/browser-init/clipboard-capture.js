// Keeps the last text a page copied, so a clipboard read returns it without the clipboard permission.
(() => {
  const clipboard = navigator.clipboard;
  if (!clipboard) return;
  let copied = null;
  const writeText = clipboard.writeText.bind(clipboard);
  const readText = clipboard.readText.bind(clipboard);
  const read = clipboard.read.bind(clipboard);

  // The browser's own write can be refused, or never settle in headless Chrome; the page still sees its copy succeed.
  clipboard.writeText = (text) => {
    copied = String(text);
    writeText(text).catch(() => undefined);
    return Promise.resolve();
  };
  addEventListener('copy', (event) => {
    const text = event.clipboardData?.getData('text/plain') || String(getSelection() ?? '');
    if (text) copied = text;
  });
  clipboard.readText = () => (copied === null ? readText() : Promise.resolve(copied));
  clipboard.read = () => (copied === null
    ? read()
    : Promise.resolve([new ClipboardItem({ 'text/plain': new Blob([copied], { type: 'text/plain' }) })]));
})();
