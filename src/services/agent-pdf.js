// Small dependency-free, paginated PDF writer. Built-in Helvetica/WinAnsi;
// unsupported scripts are replaced with '?' rather than generating invalid PDF.
const cp1252=new Map([['€',128],['‘',145],['’',146],['“',147],['”',148],['–',150],['—',151],['…',133],['Œ',140],['œ',156],['Š',138],['š',154],['Ž',142],['ž',158],['Ÿ',159]]);
function literal(value){let out='';for(const c of String(value)){const n=cp1252.get(c)??c.codePointAt(0);if(n===40||n===41||n===92)out+='\\'+String.fromCharCode(n);else if(n>=32&&n<=126)out+=String.fromCharCode(n);else if(n>=128&&n<=255)out+='\\'+n.toString(8).padStart(3,'0');else out+='?';}return `(${out})`;}
function wrap(line,max=50){const words=String(line??'').replace(/\s+/g,' ').trim().split(' ');const result=[];let part='';for(let word of words){while(word.length>max){if(part){result.push(part);part='';}result.push(word.slice(0,max));word=word.slice(max);}if(part.length+word.length+1>max){result.push(part);part=word;}else part=part?`${part} ${word}`:word;}result.push(part);return result;}
export function makeAgentPdf(title,lines){
  const wrapped=lines.flatMap(l=>wrap(l)),pages=[];for(let i=0;i<wrapped.length||i===0;i+=42)pages.push(wrapped.slice(i,i+42));
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
  const ids=[];for(const [i,page] of pages.entries()){
    const pageId=objects.length+1,contentId=pageId+1;ids.push(pageId);
    const linesPdf=['0.12 0.14 0.18 rg',`BT /F2 23 Tf 48 787 Td ${literal('DRIVE LUXURY')} Tj ET`,`BT /F2 16 Tf 48 753 Td ${literal(title)} Tj ET`,'0.55 0.45 0.22 RG 48 738 m 547 738 l S','0.12 0.14 0.18 rg',...page.map((l,k)=>`BT /F1 10 Tf 48 ${714-k*15} Td ${literal(l)} Tj ET`),`BT /F1 9 Tf 48 38 Td ${literal(`Page ${i+1} of ${pages.length}`)} Tj ET`].join('\n');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`,`<< /Length ${Buffer.byteLength(linesPdf)} >>\nstream\n${linesPdf}\nendstream`);
  }
  objects[1]=`<< /Type /Pages /Count ${pages.length} /Kids [${ids.map(id=>`${id} 0 R`).join(' ')}] >>`;
  let pdf='%PDF-1.4\n',offsets=[0];for(const [i,object] of objects.entries()){offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${object}\nendobj\n`;}
  const xref=Buffer.byteLength(pdf);pdf+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(n=>`${String(n).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf,'ascii');
}
