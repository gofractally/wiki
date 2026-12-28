// A picture is re-encoded before it leaves the device. This removes metadata,
// bounds the pixel count and keeps image transactions small.
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files[0]);
    input.oncancel = () => resolve(null);
    input.click();
  });
}
export async function compress(file, useFiles = false) {
  if (!/^image\/(jpeg|webp|png)$/.test(file.type) || file.size > 12 * 1024 * 1024)
    throw Error('Choose a JPEG, WebP or PNG no larger than 12 MB.');
  const url = URL.createObjectURL(file);
  try {
    const source = new Image();
    source.src = url;
    await source.decode();
    if (source.width * source.height > 40000000)
      throw Error('Choose an image smaller than 40 megapixels.');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    for (let bound = useFiles ? 2400 : 1600; bound >= 160; bound *= 0.76) {
      const scale = Math.min(1, bound / Math.max(source.width, source.height));
      canvas.width = Math.max(1, Math.round(source.width * scale));
      canvas.height = Math.max(1, Math.round(source.height * scale));
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.88, 0.7, 0.54]) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
        if (!blob) continue;
        // File grant is requested only on explicit confirmation. Leave room
        // for the folder actions and receipt in the shared transaction.
        if (blob.size <= (useFiles ? 480 * 1024 : 60 * 1024)) {
          if (!window.Veil) throw Error('Veil is unavailable. Nothing was uploaded.');
          await window.Veil.requireUpload(blob);
          const data = new Uint8Array(await blob.arrayBuffer());
          if (!useFiles) return { data, mime: blob.type };
          const cid = new Uint8Array(36);
          cid.set([1, 0x55, 0x12, 0x20]);
          cid.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 4);
          return { data, cid, mime: blob.type, size: data.length };
        }
      }
    }
    throw Error('The image is too complex. Try a smaller crop.');
  } finally {
    URL.revokeObjectURL(url);
  }
}
// Keep only current-route image bytes. A new session, losing authorization
// or leaving the page disposes the cache. Never rely on a cross-user HTTP cache.
let loads = new Map();
export function forgetImages() {
  loads = new Map();
}

export function showImages(root, request, read, file, metadata = []) {
  const here = loads;
  const targets = [...root.querySelectorAll('[data-attachment]')];
  async function fetchImage(attachmentId) {
    const args = { ...request, attachmentId };
    const info =
      metadata.find((f) => f.id === attachmentId) || (await read({ ...args, op: 'attachment' }));
    if (!/^image\/(jpeg|webp|png)$/.test(info.mime)) throw Error('Unsupported image.');
    const bytes = info.cid.length
      ? await file(info.author, info.cid)
      : await read({ ...args, op: 'media' });
    if (
      !(bytes instanceof Uint8Array) ||
      !bytes.length ||
      bytes.length > 1048576 ||
      (info.size && info.size !== bytes.length)
    )
      throw Error('Invalid image bytes.');
    const blob = new Blob([bytes], { type: info.mime });
    return { blob, name: info.name };
  }
  async function load(target) {
    const id = Number(target.dataset.attachment);
    if (!Number.isSafeInteger(id) || id <= 0 || !target.isConnected || here !== loads) return;
    try {
      if (!here.has(id)) here.set(id, fetchImage(id));
      const { blob, name } = await here.get(id);
      if (here !== loads || !target.isConnected) return;
      const image = document.createElement('img');
      image.alt = target.dataset.caption || name;
      const url = URL.createObjectURL(blob);
      try {
        image.src = url;
        await image.decode();
        if (here === loads && target.isConnected) target.replaceWith(image);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      here.delete(id);
      target.textContent = '[Image unavailable]';
    }
  }
  async function worker() {
    while (targets.length) await load(targets.shift());
  }
  for (let t = 0; t < 3; t++) worker();
}
export function download(title, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  a.download = title.replace(/[/\\?%*:|"<>]/g, '-') + '.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
