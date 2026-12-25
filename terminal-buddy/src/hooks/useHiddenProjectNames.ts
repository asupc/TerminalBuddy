import { useMemo } from 'react';
import { useAppStore } from '../stores/appStore';
import { getAppSettings } from '../utils/settings';

/** 订阅 app-settings-changed（settingsVersion 自增），返回当前隐藏的项目 / 分组名称集合。 */
export function useHiddenProjectNames(): ReadonlySet<string> {
  const settingsVersion = useAppStore(s => s.settingsVersion);
  return useMemo(() => new Set(getAppSettings().hiddenProjects), [settingsVersion]);
}
