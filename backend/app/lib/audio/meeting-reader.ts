// All variable content is escaped text. The reader works from an extracted
// directory without Mycelia credentials, external fonts or hosted resources.
export function meetingReader(
  transcript: {
    start: number;
    end: number;
    label: string;
    number?: number;
    text: string;
  }[],
  recap: string,
) {
  const escape = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const colors = [
    "#11635d",
    "#8b4114",
    "#4747a0",
    "#862d6d",
    "#2f6829",
    "#274b7f",
  ];
  const rows = transcript.map(({ start, end, text, label, number }) => {
    const stamp = new Date(start).toISOString().slice(11, 19);
    const color = number ? colors[(number - 1) % colors.length] : "#5b646c";
    const badge = label
      ? `<strong style="color:${color}">${escape(label)}</strong> `
      : "";
    return `<p data-end="${end / 1000}"><button data-time="${
      start / 1000
    }">${stamp}</button><span>${badge}${escape(text)}</span></p>`;
  });
  return `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src 'self' file:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'">
<title>Mycelia · Meeting</title>
<style>
*{box-sizing:border-box}body{margin:auto;padding:0 16px 4rem;max-width:820px;background:#f7f9f8;color:#192d2b;font:16px/1.55 system-ui,sans-serif}
header{z-index:1;background:#f7f9f8;position:sticky;top:0;padding:14px 0;border-bottom:1px solid #cddbd4}
audio,input{display:block;width:100%}input{margin-top:12px;padding:10px;border:1px solid #9cb6af;border-radius:8px;font:inherit}
details{background:white;padding:16px;margin-top:16px;border:1px solid #dce7e2;border-radius:12px}
summary{font-weight:650;cursor:pointer}article{white-space:pre-wrap;margin-top:10px}
p{margin:0;display:flex;gap:10px;align-items:baseline;border-bottom:1px solid #e1e9e5;padding:10px 0}
p.active{background:#e0eee8}strong{display:block;font-size:.88rem}[hidden]{display:none}button{background:#e0eee8;border-radius:6px;border:0;padding:6px;color:#115546;cursor:pointer;font:14px monospace}
button:hover,button:focus{background:#176154;color:white}span,article{overflow-wrap:anywhere}
</style>
<header><audio controls preload="metadata" src="meeting.m4a"></audio>
<input type="search" placeholder="Search transcript" aria-label="Search transcript"></header>
${
    recap.trim()
      ? `<details><summary>Recap</summary><article dir="auto">${
        escape(recap.trim())
      }</article></details>`
      : ""
  }
<h2>Transcript</h2>${
    transcript.some((t) => t.label.includes("?"))
      ? "<small>? · Uncertain speaker or overlapping speech</small>"
      : ""
  }<main>${rows.join("\n")}</main>
<script>
const audio=document.querySelector("audio");
const lines=Array.from(document.querySelectorAll("main p"),p=>[p,Number(p.querySelector("button").dataset.time),Number(p.dataset.end)]);
audio.ontimeupdate=()=>{
 const t=audio.currentTime;
 for(const [p,start,end] of lines)p.classList.toggle("active",t>=start&&t<end);
};
document.querySelector("main").onclick=e=>{
 if(e.target.tagName!=="BUTTON")return;
 audio.currentTime=Number(e.target.dataset.time);
 audio.play();
};
document.querySelector("input").oninput=e=>{
 const q=e.target.value.trim().toLocaleLowerCase();
 for(const p of document.querySelectorAll("main p"))p.hidden=!p.textContent.toLocaleLowerCase().includes(q);
 const summary=document.querySelector("details");
 if(summary&&q)summary.open=false;
};
</script></html>`;
}
