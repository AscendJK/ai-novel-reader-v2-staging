/**
 * H7 那枚「**我在服务器名单里见过这本**」的记号（2026-10-15 夜制作人拍「可以扩」）。
 *
 * 它担的责任只有一件：让客户端分得开两种"服务器上没有这本"——
 * ①**还没上传过**（刚导入、当时后端不在）⇒ 照旧自动补传；②**见过、现在没了**（被管理页删过）⇒ 问用户。
 * 分不开就会误伤①：把"刚导入还没传上去"的书当成"被删过"，从此永远不推。
 *
 * 这套判据的牙在两头：`wasSeen` 说真话（见过/没见过各一臂）＋`pruneSeen` 只留本机书架上还存在的
 * （不然账会无限长：每见一本服务器上的书就记一笔）。按用户分格（`userKey`）也各一臂。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { SEEN_ON_SERVER_KEY, clearSeen, markSeen, pruneSeen, wasSeen } from "../seen-on-server";

const USER = "seen-user";
const raw = () => localStorage.getItem(`${SEEN_ON_SERVER_KEY}:${USER}`);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("sync-username", USER);
});

describe("H7｜「服务器名单里见过这本」那枚记号", () => {
  it("没见过就是没见过（正向对照：记过之后同一位 id 回 true）", () => {
    expect(wasSeen("b1"), "没有这枚记号＝把'还没上传过'误判成'被删过'的那一半").toBe(false);

    markSeen(["b1"]);

    expect(wasSeen("b1")).toBe(true);
    expect(wasSeen("b2")).toBe(false);
  });

  it("并集：同一枚 id 记两次不涨、后来记的那本也在", () => {
    markSeen(["b1"]);
    markSeen(["b1", "b2"]);

    expect(wasSeen("b1")).toBe(true);
    expect(wasSeen("b2")).toBe(true);
    expect(JSON.parse(raw()!).sort()).toEqual(["b1", "b2"]);
  });

  it("pruneSeen 只留本机书架上还存在的那些（不无限长：服务器见到的每一本都会被记一笔）", () => {
    markSeen(["b1", "b2", "b3"]);

    pruneSeen(new Set(["b1", "b3"]));

    expect(JSON.parse(raw()!).sort()).toEqual(["b1", "b3"]);
    expect(wasSeen("b2"), "本机书架都没这本了，还记着它一天就会多问一天").toBe(false);
  });

  it("按用户分格：别人那一位记的看不见（同一台机器两个账号各记各的）", () => {
    markSeen(["b1"]);
    localStorage.setItem("sync-username", "别人");

    expect(wasSeen("b1"), "读到了上一位的账＝下一位的确认框会弹错").toBe(false);

    localStorage.setItem("sync-username", USER);
    expect(wasSeen("b1")).toBe(true);
  });

  it("坏了／被清掉都当没有（本地存储里塞的是字符串、不是 JSON 时不许抛）", () => {
    localStorage.setItem(`${SEEN_ON_SERVER_KEY}:${USER}`, "{这不是 JSON");
    expect(wasSeen("b1")).toBe(false);

    clearSeen();
    expect(raw()).toBeNull();
    expect(wasSeen("b1")).toBe(false);
  });
});
