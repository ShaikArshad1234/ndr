// Masks personal data before it reaches a log line or an LLM prompt.
export function maskText(text, names = []) {
  let out = String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/g, '[phone]')
    .replace(/\b\d{6}\b/g, '[pincode]')
    .replace(/\d{7,}/g, '[number]')
    // Anything that looks like the start of a street address is cut to the end of the line.
    .replace(/\b(flat|house|h\.?\s?no|plot|door|apartment|apt)\b[^\n]*/gi, '[address]');
  for (const name of names) {
    for (const part of String(name || '').split(/\s+/).filter((p) => p.length > 2)) {
      out = out.replace(new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[name]');
    }
  }
  return out;
}

export function log(event, data = {}) {
  console.log(maskText(`${new Date().toISOString()} ${event} ${JSON.stringify(data)}`));
}
