/**
 * 「阅读口味」**本机那一层**的判据：按用户一份 ＋ 老键懒迁。
 *
 * 2026-10-15 制作人拍「乙」＝**口味不上云** ⇒ 这一档原来那些「白名单／快照／时刻／整份落回来／
 * 换回留手」的判据，跟着 `src/cloud/prefs.ts` 那一层一起撤了（沿革与代价在
 * `docs/三端同步情形总表.md` §K.6）。现在这里只管两件真实存在的事：
 *
 * 1. **按用户一份**（原③甲）：三个家人共用一台电脑，各挑各的——乙那边压根没挑过就是"没有"，
 *    不是"甲的那一份"。
 * 2. **老那一份（不带用户名的键）首次读到就地迁一次**：迁完两把都在，而且**不覆盖已有**、
 *    **不动老键**（老键是那台机器上别人的现场）。
 *
 * ⚠ 未判：`localStorage` 被隐私模式抛异常那一路走 `lib/storage` 自己的判据（`storage.test.ts`）。
 * "这一层一根电线都没有"（不许再长出云端那一层）由 `prefs-no-cloud.test.ts` 那条静态尺钉着。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { prefStorageKey, readPref, writePref } from "../prefs";

const USER = "偏好甲";
const OTHER = "偏好乙";
const FONT = "novel-reader-font-size";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
});

describe("判据 P1｜按用户一份：老那一份迁一次、不覆盖、不动老键", () => {
  it("同一条字号两个家人各读各的：乙那边压根没挑过＝没有，不是「甲的那一份」", () => {
    writePref(FONT, "26");
    localStorage.setItem("sync-username", OTHER);
    expect(readPref(FONT), "换到乙就看见甲的字号＝③甲要堵的那一格").toBeNull();
    localStorage.setItem("sync-username", USER);
    expect(readPref(FONT)).toBe("26");
  });

  it("老那一份（不带用户名）首次读到就地迁一次：迁完两把都在，老键一个字没改", () => {
    localStorage.setItem(FONT, "20");
    localStorage.setItem("sync-username", OTHER);
    expect(readPref(FONT), "读到的是老那一份（本机升级前挑的）").toBe("20");
    expect(localStorage.getItem(prefStorageKey(FONT)), "抄到按用户那把").toBe("20");
    expect(localStorage.getItem(FONT), "老键不许动——那还是这台机器上别人的现场").toBe("20");
  });

  it("已有按用户那一份＝老键盖不动它（升级后各人挑的不能被判成旧数据）", () => {
    localStorage.setItem(FONT, "20");
    localStorage.setItem(prefStorageKey(FONT), "24");
    expect(readPref(FONT)).toBe("24");
  });

  it("没登录（没 sync-username）用的就是裸键，不许拼出 key:null 那种第二把", () => {
    localStorage.removeItem("sync-username");
    expect(prefStorageKey(FONT)).toBe(FONT);
    writePref(FONT, "22");
    expect(localStorage.getItem(FONT)).toBe("22");
  });
});
