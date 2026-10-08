/**
 * user-utils 测试
 */

import { describe, it, expect, beforeEach } from "vitest";
import { userKey, getCurrentUsername, isLoggedIn, isSensitiveSettingKey } from "../user-utils";

describe("userKey", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("没有登录时返回原始 key", () => {
    expect(userKey("novel-reader-positions")).toBe("novel-reader-positions");
  });

  it("登录后返回带用户名的 key", () => {
    localStorage.setItem("sync-username", "testuser");
    expect(userKey("novel-reader-positions")).toBe("novel-reader-positions:testuser");
  });

  it("不同用户返回不同的 key", () => {
    localStorage.setItem("sync-username", "user1");
    expect(userKey("positions")).toBe("positions:user1");

    localStorage.setItem("sync-username", "user2");
    expect(userKey("positions")).toBe("positions:user2");
  });
});

describe("getCurrentUsername", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("没有登录时返回 null", () => {
    expect(getCurrentUsername()).toBeNull();
  });

  it("登录后返回用户名", () => {
    localStorage.setItem("sync-username", "testuser");
    expect(getCurrentUsername()).toBe("testuser");
  });
});

describe("isLoggedIn", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("没有登录时返回 false", () => {
    expect(isLoggedIn()).toBe(false);
  });

  it("登录后返回 true", () => {
    localStorage.setItem("sync-username", "testuser");
    expect(isLoggedIn()).toBe(true);
  });
});

/**
 * 云端那两枚必须和 AI 厂商那两枚走同一道闸门：`cloud-auth:*` 里是能读走那个人
 * 全部藏书的会话令牌，同步到别人的后端比泄漏一把 API key 更直接。
 * 判据写成"带用户后缀的也算"，因为这一族键的真实形状就是 `前缀:用户名`。
 */
describe("isSensitiveSettingKey 把云端地址、云会话与待传账一起拦下", () => {
  it("云端配置、云端会话、还没上云的那几本都算敏感", () => {
    expect(isSensitiveSettingKey("cloud-config:alice")).toBe(true);
    expect(isSensitiveSettingKey("cloud-auth:alice")).toBe(true);
    expect(isSensitiveSettingKey("cloud-config:_anonymous")).toBe(true);
    // ㉖-A 的新前缀：装的是书名与失败原因，跟着人走 ⇒ 同一道闸门
    expect(isSensitiveSettingKey("cloud-pending:alice")).toBe(true);
  });

  it("API 厂商那两枚仍旧算敏感（加云的那两枚不许把它们挤出去）", () => {
    expect(isSensitiveSettingKey("api-providers:alice")).toBe(true);
    expect(isSensitiveSettingKey("api-active-provider:alice")).toBe(true);
  });

  it("普通设置不算敏感（闸门不许写成「什么都不许同步」）", () => {
    expect(isSensitiveSettingKey("theme:alice")).toBe(false);
    expect(isSensitiveSettingKey("novel-reader-positions:alice")).toBe(false);
    expect(isSensitiveSettingKey("cloud-last-sync:alice")).toBe(false);
  });
});
