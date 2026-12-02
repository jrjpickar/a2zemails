export function normalizeContentId(value) {
 try {value=decodeURIComponent(value);} catch { /* Keep IDs with literal percent signs. */ }
 return value.trim().replace(/^<|>$/g,'').toLowerCase();
}

export function inlineImageReferences(text) {
 return [...text.matchAll(/\[cid:([^\]\r\n]+)\]/gi)].map(match=>({
  start:match.index,end:match.index+match[0].length,cid:normalizeContentId(match[1]),
 }));
}

export function embeddedImageUrl(images,cid) {
 const value=images&&Object.hasOwn(images,cid)?images[cid]:'';
 return /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)?value:'';
}
