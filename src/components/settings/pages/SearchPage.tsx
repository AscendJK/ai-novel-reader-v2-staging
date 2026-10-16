import { RAGSettings } from "../RAGSettings";
import { SettingsPage } from "./PageShell";

/** 第四页：检索（文本检索后端与嵌入模型——问答／总结／地图用的那一层）。 */
export function SearchPage() {
  return (
    <SettingsPage title="检索" description="文本检索后端与嵌入模型：问答、总结与地图都走这一层。">
      <RAGSettings />
    </SettingsPage>
  );
}
