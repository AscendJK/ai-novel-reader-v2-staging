/**
 * 工程判据面的防漂移锚（第七轮 P2 批次）。四格全是"判据的判据"：
 *
 * ① CI 探针串必须与本地 verify 等价：pages.yml 与 release-backend.yml 曾漏挂第 12 只
 *    probe:tts-timer（verify 链 12 只、CI 只挂 11）——本机 verify 与 CI 从此不等价，
 *    R6G-03「ready 前不踢人」判据在两条 CI 上都无回归。这条锚从 package.json 的
 *    verify 串里**现提取**探针名单，逐只到两条 workflow 里找，加探针忘挂 CI 会当场红。
 * ② pack-gate 第⑥格（dist 新鲜度）的 build 输入树必须含 COI 两只真实输入：
 *    build 链是 `vite build && node scripts/inject-coi.cjs`，sw.js 的 COI 段来自
 *    `scripts/coi-sw.js`——漏掉＝改 COI 不重 build 判 fresh，发出去的包带旧注入。
 * ③ probe-server-boot 的 DATA_HARDCODE 判据：扫描面必须含 server/middleware/，
 *    正则必须咬得住三种最自然的硬编码拼法（实测 MISS 过的形状）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(fileURLToPath(import.meta.url), "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");

describe("CI 探针串与本地 verify 等价", () => {
  const verifyScript = JSON.parse(read("package.json")).scripts.verify as string;
  const probes = [...verifyScript.matchAll(/npm run (probe:[\w-]+)/g)].map((m) => m[1]);

  it("verify 串里确实存在探针（锚自身别空转）", () => {
    expect(probes.length, "verify 串里应提取到探针名单").toBeGreaterThan(5);
  });

  for (const workflow of [".github/workflows/pages.yml", ".github/workflows/release-backend.yml"]) {
    it(`${workflow} 挂上了 verify 串里的每一只探针`, () => {
      const yml = read(workflow);
      const missing = probes.filter((p) => !yml.includes(p));
      expect(missing, "缺了这些探针＝CI 与本机 verify 不等价").toEqual([]);
    });
  }
});

describe("pack-gate 新鲜度的 build 输入树", () => {
  it("必须含 COI 两只真实输入（build 链 = vite build && node scripts/inject-coi.cjs）", () => {
    const gate = read("scripts/lib/pack-gate.mjs");
    expect(gate).toMatch(/["']scripts\/coi-sw\.js["']/);
    expect(gate).toMatch(/["']scripts\/inject-coi\.cjs["']/);
  });
});

describe("probe-server-boot 的硬编码 data 目录判据", () => {
  /** 从探针源码里现提取 DATA_HARDCODE 正则本体，对真实拼法做行为级检查 */
  function dataHardcode(): RegExp {
    const src = read("scripts/probe-server-boot.mjs");
    const m = src.match(/const DATA_HARDCODE = (\/.+\/[a-z]*)/);
    expect(m, "探针里必须还有 DATA_HARDCODE 正则").toBeTruthy();
    return new Function(`return ${m![1]}`)() as RegExp;
  }

  it("扫描面含 server/middleware/ 子目录", () => {
    expect(read("scripts/probe-server-boot.mjs")).toMatch(/["']middleware["']/);
  });

  it("正则咬得住三种最自然的硬编码拼法（曾实测 MISS）", () => {
    const re = dataHardcode();
    expect(`path.join(__dirname, "..", "data")`).toMatch(re);
    expect(`path.resolve(__dirname, "../data")`).toMatch(re);
    expect(`path.join(dir, "data")`).toMatch(re);
  });

  it("对照臂：不带 data 的普通路径不许误伤", () => {
    const re = dataHardcode();
    expect(`path.join(__dirname, "routes")`).not.toMatch(re);
    expect(`"tts-cache/model"`).not.toMatch(re);
  });
});

describe("TTS 配置的「校验着却不用」防复发（第七轮 P2）", () => {
  it("tts-worker.py 的 rule_fsts 必须真的接上三个中文 FST（官方 kokoro 用法；下载校验着却传空串）", () => {
    const py = read("server/tts-worker.py");
    const m = py.match(/rule_fsts\s*=\s*(.+)/);
    expect(m, "rule_fsts 配置行必须存在").toBeTruthy();
    for (const fst of ["date-zh.fst", "number-zh.fst", "phone-zh.fst"]) {
      expect(m![1], `rule_fsts 必须含 ${fst}`).toContain(fst);
    }
  });

  it("模型齐套判定必须真的过目录闸（纯文件清单盖不住 espeak-ng-data 这个目录）", () => {
    const rag = read("server/routes/rag.js");
    const wired = [...rag.matchAll(/dirsComplete\(TTS_MODEL_CACHE/g)].length;
    expect(wired, "两处模型腿（gate isReady＋status 检查）都必须接目录级齐套").toBe(2);
  });

  it("admin 备份页的事件委托必须只挂一次（loadBackups 每次重挂＝点一次确认弹 N 个）", () => {
    expect(read("server/admin.html")).toMatch(/backupClickBound/);
  });
});

describe("rag/index.ts 的 IDB 淘汰清理（P2）", () => {
  it("onCacheEviction 处理器必须调 lruDelete（否则 LRU_CACHE 留孤儿向量，「清除缓存」清不干净）", () => {
    const src = read("src/rag/index.ts");
    const block = src.slice(src.indexOf("onCacheEviction((evicted)"), src.indexOf("onCacheEviction((evicted)") + 400);
    expect(block, "淘汰回调里必须释放嵌入检索层的 LRU 引用").toMatch(/lruDelete\(e\.id\)/);
  });
});

describe("EPUB 解析的内存峰值（P2）", () => {
  it("全文聚合必须走数组 join（逐段 += 每次生成新串，峰值约为体积闸预算两倍）", () => {
    const src = read("src/parsers/epub.ts");
    expect(src, "必须攒数组最后 join").toContain("fullTextParts.join(");
    expect(src, "不许再逐段 +=").not.toContain("fullText += text");
  });
});

describe("发版 .bat 的 install 守卫（P2）", () => {
  for (const f of ["start.bat", "start-backend.bat", "start-full-backend.bat"]) {
    it(`${f} 括号块内不许用解析期展开的 %errorlevel%`, () => {
      const src = read(f);
      // 块内 %errorlevel% 在整块解析期展开（npm 还没跑）＝守卫死代码；
      // 顶层不在块内的那几处是对的，只拦块内形状（缩进 4 空格起）
      expect(src, `${f} 的块内守卫必须用 !errorlevel! 延迟展开`).not.toMatch(/^ {4}if %errorlevel%/m);
      expect(src).toMatch(/enabledelayedexpansion/);
    });
  }
});

// 第八轮 P2（制作人拍板③）：备份恢复成功＝进程 exit(0)，四个启动脚本原本单发 node
// 没人拉起——管理页只能让你手动重启。脚本加重启腿（干净退出才拉起，ANR_NO_AUTO_RESTART=1
// 逃生闸给守护进程用户）；静态锚防「改回去没人知道」。
describe("启动脚本的恢复自愈腿（第八轮 P2）", () => {
  for (const f of ["start.bat", "start-backend.bat", "start-full-backend.bat"]) {
    it(`${f} 干净退出后重启，且带 ANR_NO_AUTO_RESTART 逃生闸`, () => {
      const src = read(f);
      expect(src, `${f} 缺恢复自愈腿（干净退出应自动拉起）`).toMatch(/equ 0 if not defined ANR_NO_AUTO_RESTART/);
      expect(src, `${f} 的重启腿要提示逃生闸`).toMatch(/ANR_NO_AUTO_RESTART/);
    });
  }
  for (const f of ["start.sh", "start-backend.sh", "start-full-backend.sh"]) {
    it(`${f} 干净退出后重启，且带 ANR_NO_AUTO_RESTART 逃生闸`, () => {
      const src = read(f);
      expect(src, `${f} 缺恢复自愈腿（干净退出应自动拉起）`).toMatch(/-z "\$ANR_NO_AUTO_RESTART"/);
      // 第八轮 P2：起法改成绝对路径（cleanup 的 pgrep -f 才认得到）——锚跟着重钉
      expect(src).toMatch(/node "\$SCRIPT_DIR\/server\/index\.js"/);
    });
  }
});

describe("启动脚本绝对路径起法与证书安装闸（第八轮 P2）", () => {
  it("sh 脚本全部用 $SCRIPT_DIR 绝对路径起 node（命令行带项目路径，cleanup 的 pgrep -f 才认得到）", () => {
    for (const f of ["start.sh", "start-backend.sh", "start-full-backend.sh"]) {
      const src = read(f);
      expect(src, `${f} 要定义 SCRIPT_DIR 绝对路径`).toMatch(/SCRIPT_DIR=/);
      expect(src, `${f} 起服务要带绝对路径`).toMatch(/node "\$SCRIPT_DIR\/server\/index\.js"/);
      expect(src, `${f} 不许再留相对路径起法`).not.toMatch(/^node server\/index\.js/m);
    }
  });

  it("bat 脚本全部用 %~dp0 绝对路径起 node（ps1 的项目路径匹配同理）", () => {
    for (const f of ["start.bat", "start-backend.bat", "start-full-backend.bat"]) {
      const src = read(f);
      // 正则里 \\ 是一个字面反斜杠（bat 路径分隔符）
      expect(src, `${f} 起服务要带绝对路径`).toMatch(/node "%~dp0server\\index\.js"/);
      expect(src, `${f} 不许再留相对路径起法`).not.toMatch(/^node server\\index\.js/m);
    }
  });

  it("start.sh 的 mkcert -install 与 ANR_MKCERT_INSTALL 同闸（默认不装信任库，与 index.js 同口径）", () => {
    const src = read("start.sh");
    expect(src).toMatch(/ANR_MKCERT_INSTALL/);
    expect(src, "裸 -install 不许再出现（无条件装信任库是启动脚本绕闸的旧病）").not.toMatch(/mkcert -install /);
  });

  it("start.bat 的 certutil 装信任库也同闸（它连 mkcert 都不用，比立案还多一条绕闸的路）", () => {
    const src = read("start.bat");
    const gateAt = src.indexOf("ANR_MKCERT_INSTALL");
    const certutilAt = src.indexOf("certutil -addstore");
    expect(gateAt, "闸要在场").toBeGreaterThan(-1);
    expect(certutilAt, "certutil 要在场").toBeGreaterThan(-1);
    expect(certutilAt, "certutil 必须住在闸的分支里（闸先出现）").toBeGreaterThan(gateAt);
    expect(src).toMatch(/Skipping SSL certificate install/);
  });
});
