// What a failed check's finding keeps of the output the check printed: the start and the end, since the cause is
// printed first as often as last. Output that fits is kept whole.
const CHECK_OUTPUT_LIMIT = 4000;
const HEAD_LIMIT = 1500;
const TAIL_LIMIT = 2500;

export function checkOutputExcerpt(output: string): string {
  if (output.length <= CHECK_OUTPUT_LIMIT) return output;
  let head = output.slice(0, HEAD_LIMIT);
  const headBreak = head.lastIndexOf("\n");
  if (headBreak > 0 && output[HEAD_LIMIT] !== "\n") {
    head = head.slice(0, headBreak);
  }
  // A cut inside a surrogate pair would leave a lone half in the finding.
  if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
  let tail = output.slice(-TAIL_LIMIT);
  const tailBreak = tail.indexOf("\n");
  if (tailBreak >= 0 && output[output.length - TAIL_LIMIT - 1] !== "\n") {
    tail = tail.slice(tailBreak + 1);
  }
  if (/^[\udc00-\udfff]/.test(tail)) tail = tail.slice(1);
  const cut = output.length - head.length - tail.length;
  return `${head}\n[... ${cut} characters cut ...]\n${tail}`;
}
