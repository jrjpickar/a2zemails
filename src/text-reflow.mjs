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
