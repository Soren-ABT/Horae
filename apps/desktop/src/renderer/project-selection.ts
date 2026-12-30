import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  NavigationProject,
  NavigationSnapshot,
} from '../../../../packages/contracts/src/navigation.js';

export function selectedProject(projects: readonly NavigationProject[], id: string | null) {
  return id ? (projects.find((project) => project.id === id && !project.deletedAt) ?? null) : null;
}

export function navigationWithProject(
  current: NavigationSnapshot,
  saved: NavigationProject,
): NavigationSnapshot {
  const prior = current.projects.find((item) => item.id === saved.id);
  if (prior && prior.revision >= saved.revision) return current;
  const projects = current.projects.filter((item) => item.id !== saved.id);
  projects.push(saved);
  projects.sort((left, right) => left.name.localeCompare(right.name));
  return { ...current, projects };
}

/** A successful save can precede its desktop refresh. Publish the returned
 * directory entry and the selection in the same update. Dismissing the dialog
 * or selecting elsewhere gives the reader ownership of the draft again. */
export function useProjectSelection(
  initial: string | null,
  setNavigation: Dispatch<SetStateAction<NavigationSnapshot>>,
  navigationIntent: RefObject<number>,
) {
  const [projectId, setId] = useState(initial);
  const [projectEditor, setEditor] = useState<NavigationProject | null>();
  const owner = useRef(0);
  const projectEpoch = useRef(0);
  const setProjectId = useCallback((id: string | null) => {
    owner.current++;
    setId(id);
  }, []);
  const setProjectEditor = useCallback((project: NavigationProject | null | undefined) => {
    owner.current++;
    setEditor(project);
  }, []);
  const beginProjectSave = () => {
    const token = ++owner.current;
    const route = navigationIntent.current;
    return (saved: NavigationProject) => {
      projectEpoch.current++;
      setNavigation((current) => navigationWithProject(current, saved));
      if (token !== owner.current || route !== navigationIntent.current) return false;
      setProjectId(saved.id);
      setProjectEditor(undefined);
      return true;
    };
  };
  return {
    projectId,
    setProjectId,
    projectEditor,
    setProjectEditor,
    beginProjectSave,
    projectEpoch,
  };
}
