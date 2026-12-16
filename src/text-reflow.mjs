// Plain-text mail is often hard-wrapped at ~60-78 columns by the sender.
// Join those wrapped lines so the reader wraps to its own width.
const bullet = /^\s*(?:[-*•–]|\d+[.)])\s/;
const sentenceEnd = /[.!?:;]["')\]]?$/;
const bareUrl = /^\s*\[?\s*https?:\/\/\S+\s*\]?\s*$/i;
// Image/logo/tracking references that carry no reading value.
const imageUrl = /^\s*\[\s*https?:\/\/\S+?\.(?:png|jpe?g|gif|webp|svg)(?:\?\S*)?\s*\]\s*$/i;
const label = /^\s*(?:[\w' -]{1,40} )?(?:logo|logo image|image|banner)\s*$/i;

export function reflowPlainText(lines) {
 const out = [];
 let lastLen = 0;
 for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const next = lines[i + 1];
  // "PlanHub logo" label followed by its bracketed link: drop both.
  if (label.test(line) && next !== undefined && (imageUrl.test(next) || bareUrl.test(next))) { i++; continue; }
  if (imageUrl.test(line)) continue;
  const prev = out.at(-1);
  const wrapped = prev !== undefined && prev.trim() && line.trim() &&
   lastLen >= 40 && lastLen <= 90 && !sentenceEnd.test(prev.trimEnd()) &&
   !bullet.test(line) && !bareUrl.test(line) && !bareUrl.test(prev) && !/^\s*\w[\w ]{0,20}:\s/.test(line);
  if (wrapped) out[out.length - 1] = prev.trimEnd() + ' ' + line.trim();
  else out.push(line);
  lastLen = line.length;
 }
 return out;
}

// Shared reader parsing for quoted plain-text forwards. Preserve paragraph and header boundaries.
const quotePrefix = /^[ \t\u00a0]*>(?:[ \t\u00a0]*>)*[ \t\u00a0]?/;
const logoPlaceholder = /^\s*\[(?:logo(?: image)?|[^\]\n]{1,40} logo)\]\s*(?:https?:\/\/\S+)?\s*$/i;

/** @param {string} body @returns {Array<{quoted:boolean,lines:string[]}>} */
export function splitMessageText(body) {
 const blocks=[];
 const lines=body.replace(/\r\n?/g,'\n').split('\n');
 let block;

 for (const [index,line] of lines.entries()) {
  const quoted=quotePrefix.test(line) ||
   (!line.trim() && Boolean(block?.quoted) && quotePrefix.test(lines[index+1]||''));
  const content=quoted?line.replace(quotePrefix,''):line;
  if (logoPlaceholder.test(content)) continue;
  if (!block || block.quoted!==quoted) {
   block={quoted,lines:[]};
   blocks.push(block);
  }
  if (content.trim() || (block.lines.length && block.lines.at(-1)?.trim())) block.lines.push(content);
 }
 for (const item of blocks) item.lines=reflowPlainText(item.lines);
 return blocks.filter(item=>item.lines.some(line=>line.trim()));
}

