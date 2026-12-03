/**
 * 给 AI 上传文档：在浏览器里把文档里的文字读出来，连同用户的要求一起发给 AI 去分析、拆任务。
 * 支持：PDF、Word（.docx）、PowerPoint（.pptx）、Excel（.xlsx）、文本（.txt .md .csv .json .html）。
 * PDF 用 pdf.js、Office 文件用 JSZip（用到时才从 CDN 加载，不加大 App 体积）。
 * 只读文字，不读图片；扫描版 PDF（整页是图片）读不出字，会提示改用截图。
 */
export type DocAttach = {
  id: string;
  name: string;
  /** pdf / docx / pptx / xlsx / text */
  kind: string;
  /** PDF 页数 / 幻灯片张数 / 工作表个数 */
  pages?: number;
  text: string;
  /** 原文太长被截断了 */
  truncated?: boolean;
};

export const MAX_DOCS = 3;
/** 每份文档最多给 AI 多少字（太长的截断，免得超过 AI 的上下文） */
export const DOC_MAX_CHARS = 24000;
export const DOC_ACCEPT = '.pdf,.docx,.pptx,.xlsx,.txt,.md,.markdown,.csv,.json,.html,.htm';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
const JSZIP = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';

const loaded = new Map<string, Promise<void>>();
function loadScript(src: string): Promise<void> {
  const hit = loaded.get(src);
  if (hit) return hit;
  const p = new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loaded.delete(src);
      reject(new Error('读取文档的组件没加载成功（需要联网），请检查网络后再试'));
    };
    document.head.appendChild(s);
  });
  loaded.set(src, p);
  return p;
}

const decode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');

export function pickDocFiles(): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = DOC_ACCEPT;
    input.multiple = true;
    input.style.display = 'none';
    input.onchange = () => {
      resolve(Array.from(input.files ?? []));
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}

export function isDocFile(f: File): boolean {
  return /\.(pdf|docx|pptx|xlsx|txt|md|markdown|csv|json|html?)$/i.test(f.name);
}

async function readPdf(file: File): Promise<{ text: string; pages: number }> {
  await loadScript(PDFJS);
  const lib = (window as any).pdfjsLib;
  if (!lib) throw new Error('PDF 组件没加载成功');
  lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const out: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    // 按行拼：同一行的片段连起来，换行的地方断开
    let line = '';
    const lines: string[] = [];
    let lastY: number | null = null;
    for (const it of tc.items as { str: string; transform: number[]; hasEOL?: boolean }[]) {
      const y = it.transform?.[5];
      if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 2 && line) {
        lines.push(line);
        line = '';
      }
      line += it.str;
      if (it.hasEOL) {
        lines.push(line);
        line = '';
      }
      lastY = y ?? lastY;
    }
    if (line) lines.push(line);
    const body = lines.map(l => l.trim()).filter(Boolean).join('\n');
    out.push(`【第 ${i} 页】\n${body}`);
  }
  return { text: out.join('\n\n'), pages: pdf.numPages };
}

async function zipOf(file: File) {
  await loadScript(JSZIP);
  const JSZip = (window as any).JSZip;
  if (!JSZip) throw new Error('Office 文件组件没加载成功');
  return JSZip.loadAsync(await file.arrayBuffer());
}

async function readDocx(file: File): Promise<{ text: string }> {
  const zip = await zipOf(file);
  const xml: string = (await zip.file('word/document.xml')?.async('string')) ?? '';
  const paras = xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) ?? [];
  const lines = paras.map(p => {
    const t = (p.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? []).map(x => decode(x.replace(/<[^>]+>/g, ''))).join('');
    const h = p.match(/<w:pStyle w:val="(?:Heading|标题)\s*(\d)"/i);
    const li = /<w:numPr>/.test(p);
    return h ? `${'#'.repeat(Number(h[1]) || 1)} ${t}` : li && t ? `- ${t}` : t;
  });
  return { text: lines.filter(l => l.trim()).join('\n') };
}

async function readPptx(file: File): Promise<{ text: string; pages: number }> {
  const zip = await zipOf(file);
  const names = Object.keys(zip.files)
    .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1]));
  const out: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const xml: string = await zip.file(names[i]).async('string');
    const paras = (xml.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []).map(p =>
      (p.match(/<a:t>([^<]*)<\/a:t>/g) ?? []).map(x => decode(x.replace(/<[^>]+>/g, ''))).join('')
    );
    // 备注页（讲者备注）也读一下
    const notesName = `ppt/notesSlides/notesSlide${names[i].match(/(\d+)\.xml$/)![1]}.xml`;
    const notesXml: string = (await zip.file(notesName)?.async('string')) ?? '';
    const notes = (notesXml.match(/<a:t>([^<]*)<\/a:t>/g) ?? []).map(x => decode(x.replace(/<[^>]+>/g, ''))).join(' ').trim();
    out.push(`【第 ${names[i].match(/(\d+)\.xml$/)![1]} 张幻灯片】\n${paras.filter(Boolean).join('\n')}${notes && !/^\d+$/.test(notes) ? `\n（备注：${notes}）` : ''}`);
  }
  return { text: out.join('\n\n'), pages: names.length };
}

async function readXlsx(file: File): Promise<{ text: string; pages: number }> {
  const zip = await zipOf(file);
  const ssXml: string = (await zip.file('xl/sharedStrings.xml')?.async('string')) ?? '';
  const shared = (ssXml.match(/<si>[\s\S]*?<\/si>/g) ?? []).map(si =>
    (si.match(/<t[^>]*>([^<]*)<\/t>/g) ?? []).map(x => decode(x.replace(/<[^>]+>/g, ''))).join('')
  );
  const wbXml: string = (await zip.file('xl/workbook.xml')?.async('string')) ?? '';
  const sheetNames = (wbXml.match(/<sheet [^>]*name="([^"]*)"/g) ?? []).map(x => decode(x.match(/name="([^"]*)"/)![1]));
  const sheets = Object.keys(zip.files)
    .filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1]));
  const out: string[] = [];
  for (let i = 0; i < sheets.length; i++) {
    const xml: string = await zip.file(sheets[i]).async('string');
    const rows = (xml.match(/<row[^>]*>[\s\S]*?<\/row>/g) ?? []).map(r =>
      (r.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? [])
        .map(c => {
          const t = c.match(/ t="(\w+)"/)?.[1];
          const v = c.match(/<v>([^<]*)<\/v>/)?.[1];
          if (t === 's' && v !== undefined) return shared[Number(v)] ?? '';
          if (t === 'inlineStr') return decode((c.match(/<t[^>]*>([^<]*)<\/t>/)?.[1] ?? ''));
          return v !== undefined ? decode(v) : '';
        })
        .join('\t')
        .replace(/\t+$/, '')
    );
    out.push(`【工作表：${sheetNames[i] ?? i + 1}】\n${rows.filter(r => r.trim()).join('\n')}`);
  }
  return { text: out.join('\n\n'), pages: sheets.length };
}

export async function readDoc(file: File): Promise<DocAttach> {
  const ext = (file.name.match(/\.(\w+)$/)?.[1] ?? '').toLowerCase();
  let kind = 'text';
  let text = '';
  let pages: number | undefined;
  if (ext === 'pdf') {
    kind = 'pdf';
    ({ text, pages } = await readPdf(file));
    if (text.replace(/【第 \d+ 页】|\s/g, '').length < 20 * Math.max(1, pages ?? 1) * 0.2)
      throw new Error(`「${file.name}」读不出文字（可能是扫描版 / 图片做的 PDF）。可以截几张图用「🖼️ 图片」发给 AI`);
  } else if (ext === 'docx') {
    kind = 'docx';
    ({ text } = await readDocx(file));
  } else if (ext === 'pptx') {
    kind = 'pptx';
    ({ text, pages } = await readPptx(file));
  } else if (ext === 'xlsx') {
    kind = 'xlsx';
    ({ text, pages } = await readXlsx(file));
  } else if (/^html?$/.test(ext)) {
    const raw = await file.text();
    text = decode(raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n').replace(/<[^>]+>/g, ''));
  } else if (/^(txt|md|markdown|csv|json)$/.test(ext)) {
    text = await file.text();
  } else if (/^(doc|ppt|xls)$/.test(ext)) {
    throw new Error(`「${file.name}」是旧版 Office 格式，请另存为 .${ext}x 再上传`);
  } else {
    throw new Error(`暂时读不了「${file.name}」这种文件，支持 PDF / Word / PPT / Excel / 文本`);
  }
  text = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new Error(`「${file.name}」里没读到文字`);
  const truncated = text.length > DOC_MAX_CHARS;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name,
    kind,
    pages,
    text: truncated ? text.slice(0, DOC_MAX_CHARS) : text,
    truncated,
  };
}

const KIND_CN: Record<string, string> = { pdf: 'PDF', docx: 'Word', pptx: 'PPT', xlsx: 'Excel', text: '文本' };
export function docLabel(d: Pick<DocAttach, 'name' | 'kind' | 'pages' | 'text'>) {
  const unit = d.kind === 'pptx' ? '张' : d.kind === 'xlsx' ? '个表' : '页';
  const n = d.text.length;
  return `${d.name}（${KIND_CN[d.kind] ?? d.kind}${d.pages ? ` · ${d.pages} ${unit}` : ''} · ${n >= 10000 ? `${(n / 10000).toFixed(1)} 万字` : `${n} 字`}）`;
}

/** 发给 AI 的文档段落 */
export function docBlock(docs: DocAttach[]): string {
  return docs
    .map(
      d =>
        `\n\n【用户上传的文档：${docLabel(d)}${d.truncated ? '，太长只截取了前面一部分' : ''}，以下是从里面读出来的文字】\n${d.text}\n【文档结束】`
    )
    .join('');
}

export const DOC_PROMPT = `

（系统说明：用户上传了上面的文档，请按他这句话的要求来做。
1. 先读懂文档：它是什么（作业要求 / 课件 PPT / 阅读材料 / 课程大纲 / 考试范围 / 项目说明…），结构是什么（章节、页数或幻灯片张数、题目和分值、要交的东西），里面写了哪些日期（截止、考试、汇报）。
2. 拆任务时每一步都对应文档里具体的部分，标题写清楚做哪部分（比如「学 PPT 第 1–8 张：认知失调」「写第 2 题（20 分）」「读第 3 章 p.45–60」），按内容多少和难度估时长（参考「学到的规律」里他的实际速度），难的部分耗能 high。
3. 文档里写了截止 / 考试日期：对应的任务填 due；他没提到、但文档里有的重要日期，在 reply 里列出来，用 ask 问要不要加进日历。
4. reply 先用 2–3 句说你从文档里看到了什么（是什么、多少内容、关键要求和日期），再说怎么拆、怎么排的。
5. 如果他只是让你总结 / 解释文档、没让排任务，就只回答，actions 留空。）`;

// 方便在浏览器控制台里检查读文档的结果
if (typeof window !== 'undefined') (window as any).__myplanReadDoc = readDoc;
