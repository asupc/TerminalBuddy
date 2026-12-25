import type { Profile, Project } from '../types';

export const DEFAULT_PROJECT_GROUP = '默认';

/** 判断项目名或配置分组（含未配置分组的「默认」）是否已被隐藏。 */
export function isGroupHidden(hidden: ReadonlySet<string>, groupName?: string | null): boolean {
  return hidden.has(groupName || DEFAULT_PROJECT_GROUP);
}

export function filterVisibleProjects(projects: Project[], hidden: ReadonlySet<string>): Project[] {
  if (hidden.size === 0) return projects;
  return projects.filter(project => !isGroupHidden(hidden, project.name));
}

export function filterVisibleProfiles(profiles: Profile[], hidden: ReadonlySet<string>): Profile[] {
  if (hidden.size === 0) return profiles;
  return profiles.filter(profile => !isGroupHidden(hidden, profile.group));
}
