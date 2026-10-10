import { expect, type Page } from "@playwright/test";
import JSZip from "jszip";

/** 阅读与书架这条路上的定位符与"喂文件"的工具。 */

export const CHAPTER_TITLES = ["第一章 风起", "第二章 云涌", "第三章 归途"];

/**
 * 三章正文，每章首句互不相同——串号（章节错位/内容混掉）一眼就能看出来。
 *
 * 每章正文必须长于 `MIN_STANDALONE_CHAPTER_CHARS`（chapter-detector.ts:110，50 字），
 * 否则短章会被并进上一章，样本看着"只有一章"。这条是实测撞出来的：短样本时
 * 卡片显示 1 章，判据全组红，而产品行为是对的。
 *
 * **`tag` 是必填的**，因为口径丁之后书的身份＝那份字节的 sha256（`src/parsers/utils.ts:31`）：
 * 同一个台架里两本"不同的书"如果字节相同，第二次导入会把第一本**原地改名成第二本**
 * （`writeNovelOnce` 的 `put` ＋ 按 novelId 删章节），于是书架上只有一本、判据却以为有两本。
 * 浏览器闸门第一轮就是这么红的：L8/L10/F13/B11 各自种了两本同字节"不同的书"，
 * 而 D16 更阴——四种同字节后最后那本的名字恰好是它一直在等的 `下拉书03`，
 * 于是四本的下拉缩成一本还照绿。参数不给就编译不过，比注释可靠。
 */
export function miniNovel(tag: string): string {
  return [
    `${CHAPTER_TITLES[0]}\n洛阳城下的雪落了三天，街面上没有一个卖炭的人。守城的兵卒围着火盆打盹，铁甲上结了一层薄霜，谁也不肯先开口说话。`,
    `${CHAPTER_TITLES[1]}\n虎牢关的鼓声一夜未停，守将把盔缨系了两遍又松开。探马第三次回报说敌军尚在三十里外，帐中无人敢信，也没人敢不信。（这一本：${tag}）`,
    `${CHAPTER_TITLES[2]}\n黑木崖上有人吹笛，笛声里带着饕餮二字的古意。山下渡口那条船等了半月，船家说从没人见崖上有人下来过。`,
  ].join("\n\n");
}

/** 长书样本的标题格式，`navEntry` 的定位锚点与它同源 */
export function longChapterTitle(n: number): string {
  return `第${n}章 渡口${n}`;
}

/**
 * `chapterCount` 章的长书。为什么要超过 10 章：滚动 hook 的懒加载批是 `LOAD_BATCH = 10`，
 * 打开书时窗口外的章节没有 content，点它走的是 `ChapterNav.tsx:58-84` 那条"先异步读库、
 * 再抑制、再滚动"的分支——三章小样本（`miniNovel`）永远碰不到这条路。
 */
export function longNovel(chapterCount = 25): string {
  const sentence =
    "石阶被水泡过了三道，缆桩上系着的麻绳换了两回，等船的人始终没有来，只有船家每天把篷布掀开又盖上，天黑了才回屋。";
  return Array.from({ length: chapterCount }, (_, i) => {
    const n = i + 1;
    return `${longChapterTitle(n)}\n渡口${n}这一站的第一句。${sentence}${sentence}`;
  }).join("\n\n");
}

export function txtFile(name: string, text: string) {
  return { name, mimeType: "text/plain", buffer: Buffer.from(text, "utf8") };
}

/** 纯中文、无 BOM 的 UTF-16：批次 E-1 的编码判据要在真字节上再验一次。 */
export function txtFileUtf16NoBom(name: string, text: string) {
  return { name, mimeType: "text/plain", buffer: Buffer.from(text, "utf16le") };
}

/**
 * 最小可用 EPUB：container.xml 指 OPF，OPF 里 dc:title + spine + manifest。
 * 章节标题写在正文里，交给同一套章节探测器切。
 */
export async function epubFile(name: string, title: string, chapters: string[]): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );
  const items = chapters.map((_, i) => `<item id="c${i}" href="ch${i}.xhtml" media-type="application/xhtml+xml"/>`).join("");
  const refs = chapters.map((_, i) => `<itemref idref="c${i}"/>`).join("");
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>佚名</dc:creator></metadata><manifest>${items}</manifest><spine>${refs}</spine></package>`,
  );
  chapters.forEach((body, i) => {
    zip.file(
      `OEBPS/ch${i}.xhtml`,
      `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body><p>${body}</p></body></html>`,
    );
  });
  return { name, mimeType: "application/epub+zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };
}

/**
 * 走真文件输入（`BookSelect.tsx:581-597` 的隐藏 input）。
 *
 * 不点"从文件夹导入"：那条路在桌面引擎上走的是 `showOpenFilePicker`（实测真页面
 * `"showOpenFilePicker" in window === true`，本地 http://localhost 就是安全上下文），
 * chooser 不是 `setInputFiles` 能喂的，点了只会挂在那一发上——**旧注释说"自动化浏览器里没有
 * 这个 API，点了只会走 catch"是假的**，别再照它推理。文件夹那一支（iOS 上唯一会走的那条
 * `webkitdirectory` 退路）由 `b2-shelf.spec.ts` 的 B18 用 iPhone UA 钉。
 */
export async function importFiles(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<void> {
  await page.locator("#novel-file-input").setInputFiles(files);
}

export function shelfCard(page: Page, title: string) {
  return page.getByRole("heading", { name: `《${title}》` });
}

export async function openBook(page: Page, title: string): Promise<void> {
  await shelfCard(page, title).click();
  await expect(page.locator(".chapter-section").first()).toBeVisible();
}

export function chapterSection(page: Page, index: number) {
  return page.locator(".chapter-section").filter({
    has: page.getByRole("heading", { name: CHAPTER_TITLES[index], exact: true, level: 2 }),
  });
}

export async function backToShelf(page: Page): Promise<void> {
  await page.getByRole("button", { name: "书架" }).click();
}

/** 目录侧栏里的章节按钮（宽屏才有，见 ReadingPanel.tsx:47）。按钮文案可能带序号前缀，所以不用 exact。 */
export function navChapter(page: Page, index: number) {
  // 必须限定在侧栏容器里：移动端那份目录抽屉（ReadingPanel.tsx:134-146）也挂着同名按钮
  return page.locator('[data-sidebar="chapter-nav"]').getByRole("button", { name: new RegExp(CHAPTER_TITLES[index]) });
}

/** 目录侧栏里 `longNovel` 的第 n 章（n 从 1 起）。收尾锚定，避免"第 2 章"前缀撞上"第 25 章"。 */
export function navEntry(page: Page, n: number) {
  return page
    .locator('[data-sidebar="chapter-nav"]')
    .getByRole("button", { name: new RegExp(`${longChapterTitle(n)}$`) });
}

/** 这一章的内容此刻在不在阅读 DOM 里（在 = 点它走同步分支，不在 = 走懒加载分支） */
export async function chapterRendered(page: Page, chapterId: string): Promise<boolean> {
  return (await page.locator(`.chapter-section[data-chapter-id="${chapterId}"]`).count()) > 0;
}

/**
 * 把 `novels` 那一行的**章数快照**（`chapterCount`，格 1 才补进 `writeNovelOnce` 的那一格）改成
 * `value`；传 `null` 就是把那一格整个抹掉。造的是真浏览器里没有任何旋钮能造出的两形：
 * ①「字数一模一样、章被切歪」＝章节探测器换了切法（`setRowChapterCount(..., 1)` 后重导，
 * 门只能靠这一格认出读法变了）；②「那本老行压根没记章数」＝升级之前那份库
 * （`setRowChapterCount(..., null)` 后重导，这一格是"不知道"，不是 0）。
 *
 * 不许空转：那一行本来没这一格、或那一格本来就等于要改的值，都直接抛——"改了个寂寞"会把判据变成恒过。
 * 走的是裸 `indexedDB`（同 `makeLegacyRow`），库里躺着的是产品刚写下的那一行，不是桩。
 */
export async function setRowChapterCount(page: Page, username: string, title: string, value: number | null): Promise<void> {
  await page.evaluate(
    ({ db, title, value }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction("novels", "readwrite");
          const store = tx.objectStore("novels");
          const all = store.getAll();
          all.onerror = () => reject(new Error("读不到 novels"));
          all.onsuccess = () => {
            const rows = all.result as Record<string, unknown>[];
            const hit = rows.find((n) => n.title === title);
            if (!hit) { reject(new Error(`库里没有《${title}》，只有：${rows.map((r) => String(r.title)).join("/")}`)); return; }
            const stored = typeof hit.chapterCount === "number" ? hit.chapterCount : undefined;
            if (stored === undefined) { reject(new Error(`《${title}》那一行本来就没有章数格，这个形状不用改`)); return; }
            if (stored === value) { reject(new Error(`《${title}》那一行的章数本来就是 ${value}，这一发改了等于没改`)); return; }
            if (value === null) delete hit.chapterCount;
            else hit.chapterCount = value;
            store.put(hit);
            tx.onerror = () => reject(new Error("改章数那一发没写进去"));
            tx.oncomplete = () => { idb.close(); resolve(); };
          };
        };
      }),
    { db: `ai-novel-reader-${username}`, title, value },
  );
}

/**
 * 读回 `novels` 那一行上甲要看的三格。这一只手存在的意义是让"重写真落了库"和"跳过真的一处没动"
 * 都能在**被写过的那个对象**上判，而不是只看那句 toast（toast 只证明门做了决定，不证明决定落成了什么）。
 * `chapterCount` 没这一格时回 `null`（不是 0）——与 `findShelfNovelByHash` 同一口径。
 */
export async function readRowShape(
  page: Page,
  username: string,
  title: string,
): Promise<{ totalChars: number; chapterCount: number | null; updatedAt: number }> {
  return page.evaluate(
    ({ db, title }) =>
      new Promise<{ totalChars: number; chapterCount: number | null; updatedAt: number }>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction("novels", "readonly");
          const all = tx.objectStore("novels").getAll();
          all.onerror = () => reject(new Error("读不到 novels"));
          all.onsuccess = () => {
            const rows = all.result as Record<string, unknown>[];
            const hit = rows.find((n) => n.title === title);
            if (!hit) { reject(new Error(`库里没有《${title}》，只有：${rows.map((r) => String(r.title)).join("/")}`)); return; }
            resolve({
              totalChars: Number(hit.totalChars),
              chapterCount: typeof hit.chapterCount === "number" ? hit.chapterCount : null,
              updatedAt: Number(hit.updatedAt),
            });
            idb.close();
          };
        };
      }),
    { db: `ai-novel-reader-${username}`, title },
  );
}

/**
 * 把刚导入那一本的 `contentHash` 抹掉，造出**旧库升级上来的那一行**（§43 那三条的前提）。
 *
 * 为什么不再用"云端关着的时候导一本"：口径丁之后书的 id 就是那枚指纹，导入这一刻必须算得出它
 * （`src/hooks/useFileParser.ts:88-94`），所以关着云端导的书**照样有指纹**——旧那条造形状的路
 * 今天造不出来了。真机上还会留着没指纹行的，只剩"升级之前那份库"，这一只手演的就是那一份。
 *
 * 不许空转：这一行本来就没那格时直接抛，免得"抹了个寂寞"把三条用例变成恒过。
 */
export async function makeLegacyRow(page: Page, username: string, title: string): Promise<void> {
  await page.evaluate(
    ({ db, title }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(db);
        open.onerror = () => reject(new Error(`打不开库 ${db}`));
        open.onsuccess = () => {
          const idb = open.result;
          const tx = idb.transaction("novels", "readwrite");
          const store = tx.objectStore("novels");
          const all = store.getAll();
          all.onerror = () => reject(new Error("读不到 novels"));
          all.onsuccess = () => {
            const rows = all.result as Record<string, unknown>[];
            const hit = rows.find((n) => n.title === title);
            if (!hit) { reject(new Error(`库里没有《${title}》，只有：${rows.map((r) => String(r.title)).join("/")}`)); return; }
            if (typeof hit.contentHash !== "string") { reject(new Error(`《${title}》本来就没有指纹，这个形状不用抹`)); return; }
            delete hit.contentHash;
            store.put(hit);
            tx.onerror = () => reject(new Error("抹掉指纹那一发没写进去"));
            tx.oncomplete = () => { idb.close(); resolve(); };
          };
        };
      }),
    { db: `ai-novel-reader-${username}`, title },
  );
}
