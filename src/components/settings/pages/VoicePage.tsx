import { TTSSettings } from "../TTSSettings";
import { SettingsPage } from "./PageShell";

/** 第三页：朗读（语音朗读引擎、听书设置）。内容就是原来那一整块，不再另加卡片。 */
export function VoicePage() {
  return (
    <SettingsPage title="朗读" description="语音朗读引擎与听书设置。">
      <TTSSettings />
    </SettingsPage>
  );
}
