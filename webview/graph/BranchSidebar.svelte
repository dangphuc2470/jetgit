<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import {
    postMessage,
    openCreateBranchDialog,
    openRenameBranchDialog,
    openCreateTagDialog,
    openCheckoutBranchDialog
  } from "$shared/vscodeApi";
  import { attachTooltip } from "$shared/tooltip";

  interface BranchInfo {
    name: string;
    remote?: boolean;
    upstream?: string;
    behind?: number;
    ahead?: number;
    [key: string]: any;
  }

  interface TagInfo {
    name: string;
    [key: string]: any;
  }

  interface BranchData {
    branches?: BranchInfo[];
    tags?: TagInfo[];
    currentBranch?: string;
    repoPath?: string;
    isSubRepo?: boolean;
    remotes?: string[];
    [key: string]: any;
  }

  interface Props {
    branchData: BranchData;
    activeBranch: string;
    onSelectActiveBranch: (branch: string) => void;
    onFilter: (filter: { branch: string }) => void;
    width?: number;
    isDragging?: boolean;
    isCollapsed?: boolean;
    advancedActions?: {
      fetchBranch?: boolean;
      fetchBranchShallow?: boolean;
      trackIntoCurrent?: boolean;
    };
    onToggleCollapse?: () => void;
  }

  let {
    branchData = {},
    activeBranch = "",
    onSelectActiveBranch,
    onFilter,
    width = 260,
    isDragging = false,
    isCollapsed = $bindable(false),
    advancedActions = {},
    onToggleCollapse
  }: Props = $props();

  // Internal reactive states
  let selectedTreeBranch = $state(activeBranch || "");

  $effect(() => {
    const ab = activeBranch;
    untrack(() => {
      if (ab !== undefined) {
        selectedTreeBranch = ab || "";
      }
    });
  });
  let searchQuery = $state("");
  let searchInputEl = $state<HTMLInputElement>();
  let folderCollapseMap = $state<Record<string, boolean>>({});
  let searchFolderCollapseMap = $state<Record<string, boolean>>({});
  let sectionCollapseMap = $state<Record<string, boolean>>({
    Local: false,
    Remote: false,
    Tags: true
  });
  let favoriteSet = $state<Set<string>>(new Set());

  // Strip toolbar overflow & menu state
  interface StripAction {
    id: string;
    label: string;
    tooltipText: string;
    shortcut?: string;
    active?: boolean;
    disabled?: boolean;
    onClick: () => void;
  }

  let stripEl = $state<HTMLDivElement>();
  let stripHeight = $state(0);
  let overflowMenu = $state<{ visible: boolean; x: number; y: number }>({
    visible: false,
    x: 0,
    y: 0
  });

  // Context menu state
  interface ContextMenuItem {
    label: string;
    shortcut?: string;
    onClick?: () => void;
    isDivider?: boolean;
    disabled?: boolean;
    children?: ContextMenuItem[];
  }

  let contextMenu = $state<{
    visible: boolean;
    x: number;
    y: number;
    items: ContextMenuItem[];
  }>({
    visible: false,
    x: 0,
    y: 0,
    items: []
  });

  let hoveredSubmenu = $state<{
    index: number;
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);

  const currentBranch = $derived(branchData?.currentBranch || (typeof window !== "undefined" ? (window as any).__GIT_CURRENT_BRANCH__ : "") || "");
  const currentRepoKey = $derived(branchData?.repoPath || (typeof window !== "undefined" ? (window as any).__GIT_REPO_PATH__ : "") || "default_repo");
  const isSubRepo = $derived(!!(branchData?.isSubRepo || (typeof window !== "undefined" ? (window as any).__IS_SUB_REPO__ : false)));

  // Toast notification helper
  function showToast(text: string) {
    if (typeof window !== "undefined" && (window as any).showToast) {
      (window as any).showToast(text);
    }
  }

  // Favorites persistence (per repository, like IntelliJ)
  function getDefaultFavorites(): Set<string> {
    const locals: string[] = Array.isArray(branchData?.local) ? branchData.local : [];
    const defaults = ["main", "master"].filter((b) => locals.includes(b));
    if (defaults.length > 0) {
      return new Set([defaults[0]]);
    }
    return new Set(["main", "master"]);
  }

  function loadFavorites(repoKey: string) {
    try {
      const raw = localStorage.getItem("jetgit_fav_branches_" + repoKey);
      if (raw) {
        favoriteSet = new Set(JSON.parse(raw));
        return;
      }
    } catch {}
    favoriteSet = getDefaultFavorites();
  }

  function saveFavorites(repoKey: string, set: Set<string>) {
    try {
      localStorage.setItem("jetgit_fav_branches_" + repoKey, JSON.stringify(Array.from(set)));
    } catch {}
  }

  function isBranchFavorite(name: string): boolean {
    return favoriteSet.has(name);
  }

  function toggleBranchFavorite(name: string) {
    if (!name) return;
    const next = new Set(favoriteSet);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
    }
    favoriteSet = next;
    saveFavorites(currentRepoKey, next);
  }

  // Folder collapse state persistence
  function loadFolderStates(repoKey: string) {
    try {
      const raw = localStorage.getItem("jetgit_folders_" + repoKey);
      if (raw) {
        folderCollapseMap = JSON.parse(raw);
        return;
      }
    } catch {}
    folderCollapseMap = {};
  }

  function saveFolderStates(repoKey: string, states: Record<string, boolean>) {
    try {
      localStorage.setItem("jetgit_folders_" + repoKey, JSON.stringify(states));
    } catch {}
  }

  $effect(() => {
    if (currentRepoKey) {
      loadFolderStates(currentRepoKey);
      loadFavorites(currentRepoKey);
    }
  });

  $effect(() => {
    if (!queryTrimmed) {
      searchFolderCollapseMap = {};
    }
  });

  onMount(() => {
    loadFavorites(currentRepoKey);
    if (!selectedTreeBranch) {
      selectedTreeBranch = activeBranch || "HEAD";
    }

    const closeMenu = () => {
      contextMenu.visible = false;
      overflowMenu.visible = false;
    };

    if (stripEl) {
      stripHeight = stripEl.clientHeight;
    }
    const ro = new ResizeObserver(() => {
      if (stripEl) {
        stripHeight = stripEl.clientHeight;
      }
    });
    if (stripEl) ro.observe(stripEl);

    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    window.addEventListener("keydown", keyHandler);

    const blurHandler = () => {
      if (Date.now() - ((window as any).__lastGraphMenuOpenedAt || 0) > 200) {
        closeMenu();
      }
    };
    window.addEventListener("blur", blurHandler);

    const visHandler = () => {
      if (document.hidden) closeMenu();
    };
    document.addEventListener("visibilitychange", visHandler);
    const msgHandler = (ev: MessageEvent) => {
      if (ev.data?.type === "closeAllMenus") {
        if (Date.now() - ((window as any).__lastGraphMenuOpenedAt || 0) > 200) {
          closeMenu();
        }
      }
    };
    window.addEventListener("message", msgHandler);
    window.addEventListener("closeAllGraphMenus", closeMenu);

    return () => {
      ro.disconnect();
      window.removeEventListener("keydown", keyHandler);
      window.removeEventListener("blur", blurHandler);
      document.removeEventListener("visibilitychange", visHandler);
      window.removeEventListener("message", msgHandler);
      window.removeEventListener("closeAllGraphMenus", closeMenu);
    };
  });

  function selectBranch(name: string) {
    selectedTreeBranch = name;
  }

  function openBranchLog(name: string) {
    selectedTreeBranch = name;
    if (onSelectActiveBranch) onSelectActiveBranch(name);
    if (onFilter) onFilter({ branch: name });
  }

  // Svelte action for attaching tooltips
  function tooltip(node: HTMLElement, param: { text: string; shortcut?: string; side?: string }) {
    attachTooltip(node, param.text, param.shortcut || "", param.side || "right");
    return {
      update(newParam: { text: string; shortcut?: string; side?: string }) {
        attachTooltip(node, newParam.text, newParam.shortcut || "", newParam.side || "right");
      }
    };
  }

  // Tree representation
  interface TreeNode {
    name: string;
    fullPath: string;
    folders: Record<string, TreeNode>;
    branches: Array<BranchInfo & { leafName: string }>;
  }

  function createTreeNode(name = "", fullPath = ""): TreeNode {
    return { name, fullPath, folders: {}, branches: [] };
  }

  function insertBranchIntoTree(root: TreeNode, parts: string[], branchObj: BranchInfo) {
    if (branchObj.name.startsWith("(") || branchObj.name.startsWith("HEAD")) {
      root.branches.push({ ...branchObj, leafName: branchObj.name });
      return;
    }
    let current = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!current.folders[part]) {
        const nextPath = current.fullPath ? current.fullPath + "/" + part : part;
        current.folders[part] = createTreeNode(part, nextPath);
      }
      current = current.folders[part];
    }
    const leafName = parts[parts.length - 1];
    current.branches.push({ ...branchObj, leafName });
  }

  function hasCurrentBranchInNode(n: TreeNode): boolean {
    if (!n || !currentBranch) return false;
    if (n.branches && n.branches.some(b => b.name === currentBranch)) return true;
    if (n.folders) {
      for (const k in n.folders) {
        if (hasCurrentBranchInNode(n.folders[k])) return true;
      }
    }
    return false;
  }

  function hasFavoriteInNode(n: TreeNode): boolean {
    if (!n) return false;
    if (n.branches && n.branches.some(b => isBranchFavorite(b.name))) return true;
    if (n.folders) {
      for (const k in n.folders) {
        if (hasFavoriteInNode(n.folders[k])) return true;
      }
    }
    return false;
  }

  const queryTrimmed = $derived(searchQuery.toLowerCase().trim());

  function filterMatches(name: string): boolean {
    if (!queryTrimmed) return true;
    return name.toLowerCase().includes(queryTrimmed);
  }

  // Local Tree construction
  const localTreeData = $derived.by(() => {
    const branches = branchData.branches || [];
    const localList = branches.filter(
      (b) => !b.remote && !b.name.startsWith("origin/") && !b.name.startsWith("(") && !b.name.includes("detached") && filterMatches(b.name)
    );
    const root = createTreeNode();
    for (const b of localList) {
      const parts = b.name.split("/");
      insertBranchIntoTree(root, parts, b);
    }
    return { list: localList, root };
  });

  // Remote Tree construction
  const remoteTreeData = $derived.by(() => {
    const branches = branchData.branches || [];
    const configuredRemotes = branchData.remotes || [];
    const remoteList = branches.filter(
      (b) => (b.remote || b.name.startsWith("origin/") || configuredRemotes.some(r => b.name.startsWith(r + "/"))) &&
             b.name.includes("/") &&
             !b.name.endsWith("/HEAD") &&
             filterMatches(b.name)
    );
    const root = createTreeNode();
    for (const b of remoteList) {
      const parts = b.name.split("/");
      insertBranchIntoTree(root, parts, { ...b, remote: true });
    }
    return { list: remoteList, root };
  });

  // Tags list
  const filteredTags = $derived.by(() => {
    const tags = branchData.tags || [];
    return tags.filter((t) => filterMatches(t.name));
  });

  // Context menu builder
  function setContextMenu(clientX: number, clientY: number, items: any[], approxWidth = 270) {
    const estHeight = items.length * 26 + 16;
    const margin = 8;
    const maxAvailHeight = Math.max(80, window.innerHeight - margin * 2);
    let menuX = clientX;
    let menuY = clientY;

    if (menuX + approxWidth > window.innerWidth - margin) {
      menuX = Math.max(margin, window.innerWidth - approxWidth - margin);
    }

    if (estHeight >= maxAvailHeight) {
      menuY = margin;
    } else {
      const spaceBelow = window.innerHeight - clientY - margin;
      const spaceAbove = clientY - margin;
      if (spaceBelow >= estHeight) {
        menuY = clientY;
      } else if (spaceAbove >= estHeight) {
        menuY = clientY - estHeight;
      } else {
        menuY = Math.max(margin, window.innerHeight - estHeight - margin);
      }
    }

    contextMenu = {
      visible: true,
      x: Math.max(0, Math.round(menuX)),
      y: Math.max(0, Math.round(menuY)),
      items
    };
  }

  function showTagContextMenu(e: MouseEvent, tagName: string) {
    e.preventDefault();
    e.stopPropagation();
    (window as any).__lastGraphMenuOpenedAt = Date.now();
    window.dispatchEvent(new CustomEvent("closeAllGraphMenus"));

    const items: Array<{
      label: string;
      shortcut?: string;
      onClick?: () => void;
      isDivider?: boolean;
      disabled?: boolean;
    }> = [];

    const closeAndRun = (action: () => void) => {
      contextMenu.visible = false;
      action();
    };

    items.push({
      label: `Checkout Tag '${tagName}'`,
      onClick: () => closeAndRun(() => postMessage("checkout", tagName))
    });
    items.push({
      label: `New Branch from '${tagName}'...`,
      onClick: () => closeAndRun(() => openCreateBranchDialog(tagName))
    });
    items.push({ isDivider: true, label: "" });
    items.push({
      label: `Compare with '${currentBranch || "HEAD"}'`,
      onClick: () => closeAndRun(() => postMessage("compareBranch", { branch: tagName, withBranch: currentBranch }))
    });
    items.push({
      label: "Show Diff with Working Tree",
      onClick: () => closeAndRun(() => postMessage("showDiff", { branch: tagName }))
    });
    items.push({ isDivider: true, label: "" });
    items.push({
      label: `Push Tag '${tagName}'`,
      onClick: () => closeAndRun(() => postMessage("pushTag", tagName))
    });
    items.push({
      label: `Delete Tag '${tagName}'...`,
      onClick: () => closeAndRun(() => postMessage("deleteTag", tagName))
    });

    setContextMenu(e.clientX, e.clientY, items);
  }

  function showBranchContextMenu(e: MouseEvent, branchName: string) {
    e.preventDefault();
    e.stopPropagation();
    (window as any).__lastGraphMenuOpenedAt = Date.now();
    window.dispatchEvent(new CustomEvent("closeAllGraphMenus"));

    const branches = branchData.branches || [];
    const isCurrent = branchName === currentBranch;
    const branchInfo = branches.find((b) => b.name === branchName);
    const isRemote = branchInfo ? (!!branchInfo.remote || branchName.startsWith("origin/")) : branchName.startsWith("origin/");

    const items: ContextMenuItem[] = [];
    hoveredSubmenu = null;

    const closeAndRun = (action: () => void) => {
      contextMenu.visible = false;
      hoveredSubmenu = null;
      action();
    };

    const buildRemoteBranchItems = (targetRemoteBranch: string): ContextMenuItem[] => {
      const rItems: ContextMenuItem[] = [];
      rItems.push({
        label: "Checkout",
        onClick: () => closeAndRun(() => {
          const slashIdx = targetRemoteBranch.indexOf('/');
          const defaultName = slashIdx !== -1 ? targetRemoteBranch.slice(slashIdx + 1) : targetRemoteBranch;
          const localExists = branches.some((b) => !b.remote && b.name === defaultName);
          if (localExists) {
            openCheckoutBranchDialog({
              remoteRef: targetRemoteBranch,
              defaultName,
              localBranches: branches.filter((b) => !b.remote).map((b) => b.name)
            });
          } else {
            postMessage("checkout", targetRemoteBranch);
          }
        })
      });
      if (advancedActions?.fetchBranch) {
        rItems.push({
          label: "Fetch Branch",
          onClick: () => closeAndRun(() => {
            showToast(`Fetching '${targetRemoteBranch}'...`);
            postMessage("fetchSingleBranch", { branch: targetRemoteBranch });
          })
        });
      }
      if (advancedActions?.fetchBranchShallow) {
        rItems.push({
          label: "Fetch Branch (--depth=1)",
          onClick: () => closeAndRun(() => {
            showToast(`Fetching '${targetRemoteBranch}' (--depth=1)...`);
            postMessage("fetchSingleBranch", { branch: targetRemoteBranch, depth: 1 });
          })
        });
      }
      if (advancedActions?.trackIntoCurrent) {
        const curBranchInfo = currentBranch ? branches.find(b => b.name === currentBranch && !b.remote) : null;
        const isAlreadyTrackingThis = curBranchInfo && curBranchInfo.upstream === targetRemoteBranch;
        if (currentBranch) {
          rItems.push({
            label: `Track into '${currentBranch}'` + (isAlreadyTrackingThis ? " (already tracked)" : ""),
            disabled: !!isAlreadyTrackingThis,
            onClick: () => closeAndRun(() => {
              showToast(`Tracking '${currentBranch}' -> '${targetRemoteBranch}'...`);
              postMessage("setUpstream", { branch: currentBranch, upstream: targetRemoteBranch });
            })
          });
        }
      }
      rItems.push({
        label: `New Branch from '${targetRemoteBranch}'...`,
        onClick: () => closeAndRun(() => openCreateBranchDialog(targetRemoteBranch))
      });
      rItems.push({
        label: `Checkout and Rebase onto '${currentBranch || "HEAD"}'`,
        onClick: () => closeAndRun(() => postMessage("checkoutAndRebase", { branch: targetRemoteBranch, onto: currentBranch }))
      });
      rItems.push({ isDivider: true, label: "" });
      rItems.push({
        label: `Compare with '${currentBranch || "HEAD"}'`,
        onClick: () => closeAndRun(() => postMessage("compareBranch", { branch: targetRemoteBranch, withBranch: currentBranch }))
      });
      rItems.push({
        label: "Show Diff with Working Tree",
        onClick: () => closeAndRun(() => postMessage("showDiff", { branch: targetRemoteBranch }))
      });
      rItems.push({ isDivider: true, label: "" });
      rItems.push({
        label: `Rebase '${currentBranch || "HEAD"}' onto '${targetRemoteBranch}'`,
        onClick: () => closeAndRun(() => postMessage("rebase", targetRemoteBranch))
      });
      rItems.push({
        label: `Merge '${targetRemoteBranch}' into '${currentBranch || "HEAD"}'`,
        onClick: () => closeAndRun(() => postMessage("mergeBranch", targetRemoteBranch))
      });
      rItems.push({ isDivider: true, label: "" });
      rItems.push({
        label: `New Worktree from '${targetRemoteBranch}'...`,
        onClick: () => closeAndRun(() => postMessage("newWorktreeFromBranch", { branch: targetRemoteBranch }))
      });
      rItems.push({ isDivider: true, label: "" });
      rItems.push({
        label: `Pull into '${currentBranch || "HEAD"}' Using Rebase`,
        onClick: () => closeAndRun(() => {
          showToast(`Pulling '${targetRemoteBranch}' using rebase...`);
          postMessage("pullIntoUsingRebase", { branch: targetRemoteBranch });
        })
      });
      rItems.push({
        label: `Pull into '${currentBranch || "HEAD"}' Using Merge`,
        onClick: () => closeAndRun(() => {
          showToast(`Pulling '${targetRemoteBranch}' using merge...`);
          postMessage("pullIntoUsingMerge", { branch: targetRemoteBranch });
        })
      });
      rItems.push({ isDivider: true, label: "" });
      rItems.push({
        label: "Delete",
        onClick: () => closeAndRun(() => {
          const remoteInfo = branches.find((b) => b.remote && b.name === targetRemoteBranch);
          postMessage("deleteBranch", {
            branch: targetRemoteBranch,
            isRemote: true,
            remote: remoteInfo?.remote
          });
        })
      });
      return rItems;
    };

    if (isCurrent) {
      items.push({
        label: `New Branch from '${branchName}'...`,
        onClick: () => closeAndRun(() => openCreateBranchDialog(branchName))
      });
      items.push({
        label: "Show Diff with Working Tree",
        onClick: () => closeAndRun(() => postMessage("showDiff", { branch: branchName }))
      });
      items.push({
        label: `New Worktree from '${branchName}'...`,
        onClick: () => closeAndRun(() => postMessage("newWorktreeFromBranch", { branch: branchName }))
      });
      items.push({ isDivider: true, label: "" });
      items.push({
        label: "Update",
        onClick: () => closeAndRun(() => {
          showToast(`Updating '${branchName}'...`);
          postMessage("pull", branchName);
        })
      });
      if (branchInfo?.upstream && advancedActions?.fetchBranchShallow) {
        items.push({
          label: `Fetch '${branchInfo.upstream}' (--depth=1)`,
          onClick: () => closeAndRun(() => {
            showToast(`Fetching '${branchInfo.upstream}' (--depth=1)...`);
            postMessage("fetchSingleBranch", { branch: branchInfo.upstream, depth: 1 });
          })
        });
      }
      items.push({
        label: "Push...",
        onClick: () => closeAndRun(() => postMessage("push", branchName))
      });
      if (branchInfo?.upstream) {
        items.push({
          label: `Tracked Branch '${branchInfo.upstream}'`,
          children: buildRemoteBranchItems(branchInfo.upstream)
        });
      }
      items.push({ isDivider: true, label: "" });
      items.push({
        label: "Rename...",
        shortcut: "F2",
        onClick: () => closeAndRun(() => openRenameBranchDialog(branchName))
      });
    } else if (isRemote) {
      items.push(...buildRemoteBranchItems(branchName));
    } else {
      items.push({
        label: "Checkout",
        onClick: () => closeAndRun(() => postMessage("checkout", branchName))
      });
      items.push({
        label: `New Branch from '${branchName}'...`,
        onClick: () => closeAndRun(() => openCreateBranchDialog(branchName))
      });
      items.push({
        label: `Checkout and Rebase onto '${currentBranch || "HEAD"}'`,
        onClick: () => closeAndRun(() => postMessage("checkoutAndRebase", { branch: branchName, onto: currentBranch }))
      });
      items.push({ isDivider: true, label: "" });
      items.push({
        label: `Compare with '${currentBranch || "HEAD"}'`,
        onClick: () => closeAndRun(() => postMessage("compareBranch", { branch: branchName, withBranch: currentBranch }))
      });
      items.push({
        label: "Show Diff with Working Tree",
        onClick: () => closeAndRun(() => postMessage("showDiff", { branch: branchName }))
      });
      items.push({ isDivider: true, label: "" });
      items.push({
        label: `Rebase '${currentBranch || "HEAD"}' onto '${branchName}'`,
        onClick: () => closeAndRun(() => postMessage("rebase", branchName))
      });
      items.push({
        label: `Merge '${branchName}' into '${currentBranch || "HEAD"}'`,
        onClick: () => closeAndRun(() => postMessage("mergeBranch", branchName))
      });
      items.push({ isDivider: true, label: "" });
      items.push({
        label: `New Worktree from '${branchName}'...`,
        onClick: () => closeAndRun(() => postMessage("newWorktreeFromBranch", { branch: branchName }))
      });
      items.push({ isDivider: true, label: "" });
      items.push({
        label: "Update",
        onClick: () => closeAndRun(() => {
          showToast(`Updating '${branchName}'...`);
          postMessage("pull", branchName);
        })
      });
      if (branchInfo?.upstream && advancedActions?.fetchBranchShallow) {
        items.push({
          label: `Fetch '${branchInfo.upstream}' (--depth=1)`,
          onClick: () => closeAndRun(() => {
            showToast(`Fetching '${branchInfo.upstream}' (--depth=1)...`);
            postMessage("fetchSingleBranch", { branch: branchInfo.upstream, depth: 1 });
          })
        });
      }
      items.push({
        label: "Push...",
        onClick: () => closeAndRun(() => postMessage("push", branchName))
      });
      if (branchInfo?.upstream) {
        items.push({
          label: `Tracked Branch '${branchInfo.upstream}'`,
          children: buildRemoteBranchItems(branchInfo.upstream)
        });
      }
      items.push({
        label: `Pull into '${currentBranch || "HEAD"}' Using Rebase`,
        onClick: () => closeAndRun(() => {
          showToast(`Pulling '${branchName}' using rebase...`);
          postMessage("pullIntoUsingRebase", { branch: branchName });
        })
      });
      items.push({
        label: `Pull into '${currentBranch || "HEAD"}' Using Merge`,
        onClick: () => closeAndRun(() => {
          showToast(`Pulling '${branchName}' using merge...`);
          postMessage("pullIntoUsingMerge", { branch: branchName });
        })
      });
      items.push({ isDivider: true, label: "" });
      items.push({
        label: "Rename...",
        shortcut: "F2",
        onClick: () => closeAndRun(() => openRenameBranchDialog(branchName))
      });
      items.push({
        label: "Delete",
        onClick: () => closeAndRun(() => postMessage("deleteBranch", branchName))
      });
    }

    setContextMenu(e.clientX, e.clientY, items);
  }

  function showGeneralBranchContextMenu(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    (window as any).__lastGraphMenuOpenedAt = Date.now();
    window.dispatchEvent(new CustomEvent("closeAllGraphMenus"));

    const items = [
      {
        label: "New Branch...",
        onClick: () => {
          contextMenu.visible = false;
          openCreateBranchDialog(currentBranch || "HEAD");
        }
      },
      {
        label: "Refresh Branches",
        onClick: () => {
          contextMenu.visible = false;
          postMessage("refreshBranches");
        }
      }
    ];

    setContextMenu(e.clientX, e.clientY, items, 220);
  }

  function showRemoteFolderContextMenu(e: MouseEvent, subNode: TreeNode) {
    e.preventDefault();
    e.stopPropagation();
    (window as any).__lastGraphMenuOpenedAt = Date.now();
    window.dispatchEvent(new CustomEvent("closeAllGraphMenus"));

    const branches = branchData.branches || [];
    const locals = branches.filter(b => !b.remote && !b.name.startsWith("("));
    const slashIdx = subNode.fullPath.indexOf("/");
    const isRootRemote = slashIdx === -1;
    const remoteName = isRootRemote ? subNode.fullPath : subNode.fullPath.slice(0, slashIdx);
    const folderSubPath = isRootRemote ? "" : subNode.fullPath.slice(slashIdx + 1);

    const targetLocals = isRootRemote
      ? locals
      : locals.filter(b => b.name === folderSubPath || b.name.startsWith(folderSubPath + "/"));

    const allTracked = targetLocals.length > 0 && targetLocals.every(b => {
      const expectedUpstream = remoteName + "/" + b.name;
      return b.upstream === expectedUpstream;
    });

    const items: Array<{
      label: string;
      shortcut?: string;
      onClick?: () => void;
      isDivider?: boolean;
      disabled?: boolean;
    }> = [];

    const closeAndRun = (action: () => void) => {
      contextMenu.visible = false;
      action();
    };

    if (isRootRemote) {
      items.push({
        label: `Fetch '${remoteName}'`,
        onClick: () => closeAndRun(() => {
          showToast(`Fetching remote '${remoteName}'...`);
          postMessage("fetchRemote", { remote: remoteName });
        })
      });
      if (advancedActions?.fetchBranchShallow) {
        items.push({
          label: `Fetch '${remoteName}' (--depth=1)`,
          onClick: () => closeAndRun(() => {
            showToast(`Fetching remote '${remoteName}' (--depth=1)...`);
            postMessage("fetchRemote", { remote: remoteName, depth: 1 });
          })
        });
      }
    }

    if (advancedActions?.trackIntoCurrent) {
      const labelText = isRootRemote
        ? `Track All Local Branches to '${remoteName}'`
        : `Track '${subNode.fullPath}' for '${folderSubPath}'`;

      items.push({
        label: labelText + (allTracked ? " (already tracked)" : ""),
        disabled: allTracked,
        onClick: () => closeAndRun(() => {
          showToast(`Tracking ${isRootRemote ? "all local branches" : `'${folderSubPath}'`} to '${remoteName}'...`);
          postMessage("trackAllBranchesToRemote", { remote: remoteName, prefix: folderSubPath || undefined });
        })
      });
    }

    if (isRootRemote) {
      items.push({ label: "", isDivider: true });
      items.push({
        label: "Edit Remote...",
        onClick: () => closeAndRun(() => {
          postMessage("editRemote", { remote: remoteName });
        })
      });
      items.push({
        label: "Remove Remote...",
        onClick: () => closeAndRun(() => {
          postMessage("removeRemote", { remote: remoteName });
        })
      });
    }

    if (items.length > 0) {
      setContextMenu(e.clientX, e.clientY, items);
    }
  }

  function toggleFolder(fullPath: string, defaultCollapsed: boolean) {
    if (queryTrimmed) {
      const isCurrentlyCollapsed = searchFolderCollapseMap[fullPath] ?? false;
      searchFolderCollapseMap = {
        ...searchFolderCollapseMap,
        [fullPath]: !isCurrentlyCollapsed
      };
      return;
    }
    const isCurrentlyCollapsed = fullPath in folderCollapseMap ? folderCollapseMap[fullPath] : defaultCollapsed;
    folderCollapseMap = {
      ...folderCollapseMap,
      [fullPath]: !isCurrentlyCollapsed
    };
    saveFolderStates(currentRepoKey, folderCollapseMap);
  }

  function toggleSection(secName: string) {
    sectionCollapseMap = {
      ...sectionCollapseMap,
      [secName]: !sectionCollapseMap[secName]
    };
  }

  function expandOrCollapseAll() {
    if (queryTrimmed) {
      const visiblePaths: string[] = [];
      const collectPaths = (node: TreeNode) => {
        if (node.folders) {
          for (const k in node.folders) {
            const sub = node.folders[k];
            visiblePaths.push(sub.fullPath);
            collectPaths(sub);
          }
        }
      };
      collectPaths(localTreeData.root);
      collectPaths(remoteTreeData.root);

      const anyOpen = visiblePaths.some(p => !(searchFolderCollapseMap[p] ?? false));
      const nextMap: Record<string, boolean> = {};
      visiblePaths.forEach(p => {
        nextMap[p] = anyOpen;
      });
      searchFolderCollapseMap = nextMap;
      return;
    }

    const anyOpen = Object.values(sectionCollapseMap).some(v => !v) || Object.values(folderCollapseMap).some(v => !v);
    const shouldCollapse = anyOpen;
    sectionCollapseMap = {
      Local: shouldCollapse,
      Remote: shouldCollapse,
      Tags: shouldCollapse
    };
    const nextMap: Record<string, boolean> = {};
    Object.keys(folderCollapseMap).forEach(k => {
      nextMap[k] = shouldCollapse;
    });
    folderCollapseMap = nextMap;
    saveFolderStates(currentRepoKey, nextMap);
  }

  function handleCollapseStrip() {
    if (onToggleCollapse) {
      onToggleCollapse();
    } else {
      isCollapsed = !isCollapsed;
    }
  }

  const isCurrentFav = $derived.by(() => {
    const target = selectedTreeBranch === "HEAD" ? currentBranch : (selectedTreeBranch || currentBranch);
    return isBranchFavorite(target);
  });

  function handleFavoriteToggle() {
    const target = selectedTreeBranch === "HEAD" ? currentBranch : (selectedTreeBranch || currentBranch);
    if (!target) return;
    toggleBranchFavorite(target);
  }

  const stripActions = $derived.by<StripAction[]>(() => {
    const deleteTarget = selectedTreeBranch || activeBranch;
    const canDelete = !!(deleteTarget && deleteTarget !== currentBranch);
    const favTarget = selectedTreeBranch || currentBranch;

    const items: StripAction[] = [
      {
        id: "newBranch",
        label: "New Branch...",
        tooltipText: "New Branch...",
        shortcut: "+",
        onClick: () => openCreateBranchDialog(selectedTreeBranch || currentBranch || "HEAD")
      },
      {
        id: "update",
        label: "Update Selected Branch",
        tooltipText: "Update Selected Branch",
        shortcut: "Fetch/Pull",
        onClick: () => {
          const target = selectedTreeBranch || currentBranch;
          if (target) {
            showToast(`Updating '${target}'...`);
            postMessage("pull", target);
          }
        }
      },
      {
        id: "delete",
        label: "Delete Selected Branch",
        tooltipText: "Delete Selected Branch",
        shortcut: "Delete",
        disabled: !canDelete,
        onClick: () => {
          if (canDelete) {
            const targetInfo = branches.find((b) => b.name === deleteTarget);
            postMessage("deleteBranch", {
              branch: deleteTarget,
              isRemote: !!targetInfo?.remote,
              remote: targetInfo?.remote
            });
          }
        }
      },
      {
        id: "compare",
        label: "Compare with Current Branch",
        tooltipText: "Compare with Current Branch",
        shortcut: "Compare",
        onClick: () => {
          const target = selectedTreeBranch || activeBranch;
          if (target) {
            postMessage("compareBranch", { branch: target, withBranch: currentBranch });
          }
        }
      },
      {
        id: "fetchAll",
        label: "Fetch All Remotes",
        tooltipText: "Fetch All Remotes",
        shortcut: "git fetch --all",
        onClick: () => postMessage("fetchAll")
      },
      {
        id: "search",
        label: "Search Branches",
        tooltipText: "Search Branches",
        shortcut: "Search",
        onClick: () => {
          if (isCollapsed) isCollapsed = false;
          tick().then(() => {
            searchInputEl?.focus();
            searchInputEl?.select();
          });
        }
      },
      {
        id: "expandAll",
        label: "Expand / Collapse All Folders",
        tooltipText: "Expand / Collapse All Folders",
        onClick: expandOrCollapseAll
      },
      {
        id: "favorite",
        label: isCurrentFav ? "Remove from Favorites" : "Add to Favorites",
        tooltipText: isCurrentFav
          ? `Remove '${favTarget}' from Favorites (★)`
          : `Add '${favTarget}' to Favorites (★)`,
        shortcut: "Favorite",
        active: isCurrentFav,
        onClick: handleFavoriteToggle
      },
      {
        id: "auth",
        label: "Git Remote Logins & Credentials",
        tooltipText: "Git Remote Logins & Credentials",
        shortcut: "Git Log In",
        onClick: () => postMessage("openAuthDialog")
      }
    ];

    if (isSubRepo) {
      items.push({
        id: "exitSubRepo",
        label: "Exit Repository (Choose Another Repo)",
        tooltipText: "Exit Repository (Choose Another Repo)",
        shortcut: "Exit",
        onClick: () => postMessage("exitSubRepo")
      });
    }

    return items;
  });

  // 12px vertical padding + 26px collapse btn + 29px per action btn (+ 2px safety margin)
  const visibleCount = $derived.by(() => {
    const totalNeeded = 38 + stripActions.length * 29;
    const effHeight = stripHeight > 0 ? stripHeight - 2 : 0;
    if (stripHeight === 0 || effHeight >= totalNeeded) {
      return stripActions.length;
    }
    const availForActions = effHeight - 67; // reserve padding + collapse + more btn
    if (availForActions <= 0) return 0;
    return Math.max(0, Math.min(stripActions.length, Math.floor(availForActions / 29)));
  });

  const visibleActions = $derived(stripActions.slice(0, visibleCount));
  const overflowItems = $derived(stripActions.slice(visibleCount));
  const showMoreBtn = $derived(overflowItems.length > 0 && (stripHeight === 0 || stripHeight - 2 >= 67));

  $effect(() => {
    if (overflowItems.length === 0 && overflowMenu.visible) {
      overflowMenu.visible = false;
    }
  });

  function toggleOverflowMenu(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (overflowMenu.visible) {
      overflowMenu.visible = false;
      return;
    }
    const btn = e.currentTarget as HTMLElement;
    const rect = btn.getBoundingClientRect();
    window.dispatchEvent(new CustomEvent("closeAllGraphMenus"));
    contextMenu.visible = false;
    (window as any).__lastGraphMenuOpenedAt = Date.now();

    const approxHeight = overflowItems.length * 26 + 16;
    const margin = 8;
    const menuX = rect.right + 4;
    let menuY = rect.top;
    if (menuY + approxHeight > window.innerHeight - margin) {
      menuY = Math.max(margin, window.innerHeight - approxHeight - margin);
    }

    overflowMenu = {
      visible: true,
      x: Math.round(menuX),
      y: Math.round(menuY)
    };
  }
</script>

<svelte:window onclick={() => { contextMenu.visible = false; overflowMenu.visible = false; }} />

<div
  class="branch-sidebar"
  class:collapsed={isCollapsed}
  style:width={isCollapsed ? "34px" : `${width}px`}
  style:min-width={isCollapsed ? "34px" : `${width}px`}
  style:transition={isDragging ? "none" : "width 0.12s ease"}
>
  <!-- Strip Toolbar (Leftmost thin strip) -->
  <div class="sidebar-strip" bind:this={stripEl}>
    <!-- Collapse / Expand Button -->
    <button
      class="sidebar-strip-btn"
      use:tooltip={{ text: isCollapsed ? "Expand Branches" : "Collapse Branches" }}
      onclick={handleCollapseStrip}
    >
      {#if isCollapsed}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      {:else}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="15 18 9 12 15 6"></polyline>
        </svg>
      {/if}
    </button>

    {#each visibleActions as item (item.id)}
      <button
        class="sidebar-strip-btn"
        class:active={item.active}
        class:exit-subrepo-btn={item.id === "exitSubRepo"}
        style={item.id === "exitSubRepo" ? "margin-top:auto;" : ""}
        use:tooltip={{ text: item.tooltipText, shortcut: item.shortcut }}
        onclick={() => item.onClick()}
      >
        {@render renderActionIcon(item.id, item.active)}
      </button>
    {/each}

    {#if showMoreBtn}
      <button
        class="sidebar-strip-btn more-actions-btn"
        class:active={overflowMenu.visible}
        use:tooltip={{ text: "More Actions...", shortcut: `${overflowItems.length}` }}
        onclick={toggleOverflowMenu}
        aria-label="More Actions"
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" style="display:block;">
          <circle cx="3.5" cy="8" r="1.4" />
          <circle cx="8" cy="8" r="1.4" />
          <circle cx="12.5" cy="8" r="1.4" />
        </svg>
      </button>
    {/if}
  </div>

  <!-- Main Sidebar Content (Tree View & Search) -->
  <div
    class="sidebar-main"
    oncontextmenu={(e) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".tree-item, .head-branch-box, .tree-folder-header")) {
        showGeneralBranchContextMenu(e);
      }
    }}
  >
    <!-- Search Box -->
    <div class="branch-search-box">
      <input
        bind:this={searchInputEl}
        type="text"
        class="branch-search-input"
        placeholder="Search branches..."
        bind:value={searchQuery}
      />
    </div>

    <!-- Tree View -->
    <div class="branch-tree-content">
      <!-- HEAD (Current Branch) box -->
      {#if currentBranch && (!queryTrimmed || currentBranch.toLowerCase().includes(queryTrimmed) || "head (current branch)".includes(queryTrimmed))}
        <div
          class="head-branch-box"
          class:selected={selectedTreeBranch === "HEAD"}
          class:filtered={activeBranch === "HEAD" || activeBranch === currentBranch}
          title={`HEAD (${currentBranch})`}
          onclick={() => selectBranch("HEAD")}
          ondblclick={() => openBranchLog("HEAD")}
          oncontextmenu={(e) => {
            selectBranch("HEAD");
            showBranchContextMenu(e, currentBranch);
          }}
        >
          <span class="head-title" style="display:inline-flex;align-items:center;gap:4px;">
            HEAD (Current Branch)
          </span>
        </div>
      {/if}

      <!-- LOCAL SECTION -->
      {#if localTreeData.list.length > 0}
        <div class="tree-section">
          <div class="tree-section-header" onclick={() => toggleSection("Local")}>
            <span class="arrow">
              {#if sectionCollapseMap.Local}
                <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M6 3.5L10.5 8L6 12.5"/>
                </svg>
              {:else}
                <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M3.5 6L8 10.5L12.5 6"/>
                </svg>
              {/if}
            </span>
            <span style="color:var(--vscode-foreground);">Local</span>
          </div>

          {#if !sectionCollapseMap.Local}
            <div class="tree-section-body">
              {@render renderTreeLevel(localTreeData.root, false)}
            </div>
          {/if}
        </div>
      {/if}

      <!-- REMOTE SECTION -->
      {#if remoteTreeData.list.length > 0}
        <div class="tree-section">
          <div class="tree-section-header" onclick={() => toggleSection("Remote")}>
            <span class="arrow">
              {#if sectionCollapseMap.Remote}
                <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M6 3.5L10.5 8L6 12.5"/>
                </svg>
              {:else}
                <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M3.5 6L8 10.5L12.5 6"/>
                </svg>
              {/if}
            </span>
            <span style="color:var(--vscode-foreground);">Remote</span>
          </div>

          {#if !sectionCollapseMap.Remote}
            <div class="tree-section-body">
              {@render renderTreeLevel(remoteTreeData.root, true)}
            </div>
          {/if}
        </div>
      {/if}

      <!-- TAGS SECTION -->
      {#if filteredTags.length > 0}
        <div class="tree-section">
          <div class="tree-section-header" onclick={() => toggleSection("Tags")}>
            <span class="arrow">
              {#if sectionCollapseMap.Tags}
                <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M6 3.5L10.5 8L6 12.5"/>
                </svg>
              {:else}
                <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
                  <path d="M3.5 6L8 10.5L12.5 6"/>
                </svg>
              {/if}
            </span>
            <span style="color:var(--vscode-foreground);">Tags</span>
          </div>

          {#if !sectionCollapseMap.Tags}
            <div class="tree-section-body">
              {#each filteredTags as t}
                <div
                  class="tree-item"
                  class:selected={selectedTreeBranch === t.name}
                  class:filtered={activeBranch === t.name}
                  title={t.name}
                  onclick={() => selectBranch(t.name)}
                  ondblclick={() => openBranchLog(t.name)}
                  oncontextmenu={(e) => showTagContextMenu(e, t.name)}
                >
                  <span class="arrow spacer" style="visibility:hidden;pointer-events:none;"></span>
                  <span class="tree-item-icon">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="display:block;color:var(--vscode-foreground);">
                      <path d="M7.707 2.293L1.295 8.705C0.904 9.096 0.904 9.729 1.295 10.119L5.881 14.705C6.271 15.096 6.904 15.096 7.295 14.705L13.707 8.293C13.895 8.105 14 7.851 14 7.586V3C14 2.448 13.552 2 13 2H8.414C8.149 2 7.895 2.105 7.707 2.293Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
                      <circle cx="10.2" cy="5.8" r="1.3" stroke="currentColor" stroke-width="1.2" fill="none"/>
                    </svg>
                  </span>
                  <span>{t.name}</span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}

      <!-- EMPTY STATE -->
      {#if localTreeData.list.length === 0 && remoteTreeData.list.length === 0 && filteredTags.length === 0 && (!currentBranch || !filterMatches(currentBranch))}
        <div style="padding:16px 12px;text-align:center;color:var(--vscode-descriptionForeground);font-size:12px;">
          {queryTrimmed ? `No branches matching "${queryTrimmed}"` : "No branches"}
        </div>
      {/if}
    </div>
  </div>
</div>

<!-- FLOATING BRANCH CONTEXT MENU -->
{#if contextMenu.visible}
  <div
    class="branch-context-menu"
    style="left:{contextMenu.x}px;top:{contextMenu.y}px;"
    data-vscode-context={JSON.stringify({ preventDefaultContextMenuItems: true })}
    oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
  >
    {#each contextMenu.items as it, idx}
      {#if it.isDivider}
        <div class="bcm-divider"></div>
      {:else}
        <div
          class="bcm-item"
          class:disabled={it.disabled}
          class:has-submenu={!!it.children?.length}
          onmouseenter={(e) => {
            if (it.children && it.children.length > 0) {
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              const subW = 280;
              const subH = Math.min(it.children.length * 26 + 16, window.innerHeight - 16);
              let sx = rect.right - 2;
              if (sx + subW > window.innerWidth - 8) {
                sx = Math.max(8, rect.left - subW + 2);
              }
              let sy = rect.top - 6;
              if (sy + subH > window.innerHeight - 8) {
                sy = Math.max(8, window.innerHeight - subH - 8);
              }
              hoveredSubmenu = { index: idx, x: sx, y: sy, items: it.children };
            } else {
              hoveredSubmenu = null;
            }
          }}
          onclick={(e) => {
            if (it.disabled || it.children?.length) return;
            e.stopPropagation();
            it.onClick?.();
          }}
        >
          <span>{it.label}</span>
          {#if it.children?.length}
            <span class="bcm-shortcut">›</span>
          {:else if it.shortcut}
            <span class="bcm-shortcut">{it.shortcut}</span>
          {/if}
        </div>
      {/if}
    {/each}
  </div>
{/if}

{#if contextMenu.visible && hoveredSubmenu}
  <div
    class="branch-context-menu bcm-submenu"
    style="left:{hoveredSubmenu.x}px;top:{hoveredSubmenu.y}px;z-index:2010;"
    data-vscode-context={JSON.stringify({ preventDefaultContextMenuItems: true })}
    oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
  >
    {#each hoveredSubmenu.items as sub}
      {#if sub.isDivider}
        <div class="bcm-divider"></div>
      {:else}
        <div
          class="bcm-item"
          class:disabled={sub.disabled}
          onclick={(e) => {
            if (sub.disabled) return;
            e.stopPropagation();
            sub.onClick?.();
          }}
        >
          <span>{sub.label}</span>
          {#if sub.shortcut}
            <span class="bcm-shortcut">{sub.shortcut}</span>
          {/if}
        </div>
      {/if}
    {/each}
  </div>
{/if}

<!-- FLOATING STRIP OVERFLOW MENU -->
{#if overflowMenu.visible && overflowItems.length > 0}
  <div
    class="branch-context-menu strip-overflow-menu"
    style="left:{overflowMenu.x}px;top:{overflowMenu.y}px;"
    data-vscode-context={JSON.stringify({ preventDefaultContextMenuItems: true })}
    onclick={(e) => e.stopPropagation()}
    oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
  >
    {#each overflowItems as it (it.id)}
      <div
        class="bcm-item"
        class:disabled={it.disabled}
        onclick={(e) => {
          if (it.disabled) return;
          e.stopPropagation();
          overflowMenu.visible = false;
          it.onClick();
        }}
      >
        <span class="ccm-icon" style={it.active ? "color:#e5a50a;opacity:1;" : ""}>
          {@render renderActionIcon(it.id, it.active)}
        </span>
        <span class="ccm-label">{it.label}</span>
        {#if it.shortcut}
          <span class="bcm-shortcut">{it.shortcut}</span>
        {/if}
      </div>
    {/each}
  </div>
{/if}

<!-- SVELTE 5 STRIP ACTION ICON SNIPPET -->
{#snippet renderActionIcon(id: string, active?: boolean)}
  {#if id === "newBranch"}
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <line x1="12" y1="5" x2="12" y2="19"></line>
      <line x1="5" y1="12" x2="19" y2="12"></line>
    </svg>
  {:else if id === "update"}
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <line x1="17" y1="7" x2="7" y2="17"></line>
      <polyline points="17 17 7 17 7 7"></polyline>
    </svg>
  {:else if id === "delete"}
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polyline points="3 6 5 6 21 6"></polyline>
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
    </svg>
  {:else if id === "compare"}
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" style="display:block;">
      <path fill-rule="evenodd" clip-rule="evenodd" d="M5.85355 8.14645C5.65829 7.95118 5.34171 7.95118 5.14645 8.14645C4.95118 8.34171 4.95118 8.65829 5.14645 8.85355L7.29289 11H0.5C0.223858 11 0 11.2239 0 11.5C0 11.7761 0.223858 12 0.5 12H7.29289L5.14645 14.1464C4.95118 14.3417 4.95118 14.6583 5.14645 14.8536C5.34171 15.0488 5.65829 15.0488 5.85355 14.8536L8.85355 11.8536L9.20711 11.5L8.85355 11.1464L5.85355 8.14645Z" fill="currentColor"/>
      <path fill-rule="evenodd" clip-rule="evenodd" d="M10.1464 1.14645C10.3417 0.951184 10.6583 0.951184 10.8536 1.14645C11.0488 1.34171 11.0488 1.65829 10.8536 1.85355L8.70711 4H15.5C15.7761 4 16 4.22386 16 4.5C16 4.77614 15.7761 5 15.5 5H8.70711L10.8536 7.14645C11.0488 7.34171 11.0488 7.65829 10.8536 7.85355C10.6583 8.04882 10.3417 8.04882 10.1464 7.85355L7.14645 4.85355L6.79289 4.5L7.14645 4.14645L10.1464 1.14645Z" fill="currentColor"/>
    </svg>
  {:else if id === "fetchAll"}
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" style="display:block;">
      <path d="M12.8536 3.14645C13.0488 3.34171 13.0488 3.65829 12.8536 3.85355L11.4393 5.26777C11.2441 5.46303 10.9275 5.46303 10.7322 5.26777C10.537 5.0725 10.537 4.75592 10.7322 4.56066L12.1464 3.14645C12.3417 2.95118 12.6583 2.95118 12.8536 3.14645Z" fill="currentColor"/>
      <path d="M10.0251 5.97487C10.2204 6.17014 10.2204 6.48672 10.0251 6.68198L8.61091 8.09619C8.41565 8.29146 8.09907 8.29146 7.90381 8.09619C7.70854 7.90093 7.70854 7.58435 7.90381 7.38909L9.31802 5.97487C9.51328 5.77961 9.82986 5.77961 10.0251 5.97487Z" fill="currentColor"/>
      <path d="M7.1967 8.8033C7.39196 8.99856 7.39196 9.31515 7.1967 9.51041L5.78249 10.9246C5.58722 11.1199 5.27064 11.1199 5.07538 10.9246C4.88012 10.7294 4.88012 10.4128 5.07538 10.2175L6.48959 8.8033C6.68485 8.60804 7.00144 8.60804 7.1967 8.8033Z" fill="currentColor"/>
      <path d="M3.5 5C3.77614 5 4 5.22386 4 5.5V7.5C4 7.77614 3.77614 8 3.5 8C3.22386 8 3 7.77614 3 7.5V5.5C3 5.22386 3.22386 5 3.5 5Z" fill="currentColor"/>
      <path d="M3.5 9C3.77614 9 4 9.22386 4 9.5V12H6.5C6.77614 12 7 12.2239 7 12.5C7 12.7761 6.77614 13 6.5 13H3.5C3.22386 13 3 12.7761 3 12.5V9.5C3 9.22386 3.22386 9 3.5 9Z" fill="currentColor"/>
      <path d="M8 12.5C8 12.2239 8.22386 12 8.5 12H10.5C10.7761 12 11 12.2239 11 12.5C11 12.7761 10.7761 13 10.5 13H8.5C8.22386 13 8 12.7761 8 12.5Z" fill="currentColor"/>
    </svg>
  {:else if id === "search"}
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <circle cx="11" cy="11" r="8"></circle>
      <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
    </svg>
  {:else if id === "expandAll"}
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polyline points="15 3 21 3 21 9"></polyline>
      <polyline points="9 21 3 21 3 15"></polyline>
      <line x1="21" y1="3" x2="14" y2="10"></line>
      <line x1="3" y1="21" x2="10" y2="14"></line>
    </svg>
  {:else if id === "favorite"}
    {#if active}
      <svg width="14" height="14" viewBox="0 0 24 24" fill="#e5a50a" stroke="#e5a50a" stroke-width="2">
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
      </svg>
    {:else}
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
      </svg>
    {/if}
  {:else if id === "auth"}
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
      <circle cx="7.5" cy="15.5" r="5.5"></circle>
      <path d="m21 2-9.6 9.6"></path>
      <path d="m15.5 7.5 2.5 2.5"></path>
      <path d="m18.5 4.5 2.5 2.5"></path>
      <circle cx="7.5" cy="15.5" r="1.5"></circle>
    </svg>
  {:else if id === "exitSubRepo"}
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
      <polyline points="16 17 21 12 16 7"></polyline>
      <line x1="21" y1="12" x2="9" y2="12"></line>
    </svg>
  {/if}
{/snippet}

<!-- SVELTE 5 RECURSIVE TREE SNIPPET -->
{#snippet renderTreeLevel(node: TreeNode, isRemoteTree: boolean)}
  {@const hasSiblingFolders = !!(node.folders && Object.keys(node.folders).length > 0)}
  {@const curBranchObj = node.branches.find(b => b.name === currentBranch)}
  {@const allFolderKeys = Object.keys(node.folders)}
  {@const curFolders = allFolderKeys.filter(k => hasCurrentBranchInNode(node.folders[k])).sort((a, b) => a.localeCompare(b))}
  {@const favBranches = node.branches.filter(b => isBranchFavorite(b.name) && b.name !== currentBranch).sort((a, b) => a.leafName.localeCompare(b.leafName))}
  {@const favFolders = allFolderKeys.filter(k => !hasCurrentBranchInNode(node.folders[k]) && hasFavoriteInNode(node.folders[k])).sort((a, b) => a.localeCompare(b))}
  {@const otherFolders = allFolderKeys.filter(k => !hasCurrentBranchInNode(node.folders[k]) && !hasFavoriteInNode(node.folders[k])).sort((a, b) => a.localeCompare(b))}
  {@const nonFavBranches = node.branches.filter(b => !isBranchFavorite(b.name) && b.name !== currentBranch).sort((a, b) => a.leafName.localeCompare(b.leafName))}

  <!-- 1. Current Branch (HEAD) at top level -->
  {#if curBranchObj}
    {@render renderBranchItem(curBranchObj, hasSiblingFolders)}
  {/if}

  <!-- 2. Folders containing Current Branch -->
  {#each curFolders as fk}
    {@render renderFolderItem(node.folders[fk], fk, isRemoteTree)}
  {/each}

  <!-- 3. Favorite Branches -->
  {#each favBranches as b}
    {@render renderBranchItem(b, hasSiblingFolders)}
  {/each}

  <!-- 4. Folders containing Favorite Branches -->
  {#each favFolders as fk}
    {@render renderFolderItem(node.folders[fk], fk, isRemoteTree)}
  {/each}

  <!-- 5. Other Folders -->
  {#each otherFolders as fk}
    {@render renderFolderItem(node.folders[fk], fk, isRemoteTree)}
  {/each}

  <!-- 6. Non-Favorite Branches -->
  {#each nonFavBranches as b}
    {@render renderBranchItem(b, hasSiblingFolders)}
  {/each}
{/snippet}

<!-- SVELTE 5 BRANCH ITEM SNIPPET -->
{#snippet renderBranchItem(b: BranchInfo & { leafName: string }, hasSiblingFolders: boolean)}
  {@const isCur = b.name === currentBranch}
  {@const isFav = isBranchFavorite(b.name)}
  {@const isSelected = selectedTreeBranch === b.name}
  {@const isFiltered = activeBranch === b.name}

  <div
    class="tree-item"
    class:selected={isSelected}
    class:filtered={isFiltered}
    class:current-head={isCur && !isSelected}
    title={b.name}
    onclick={() => selectBranch(b.name)}
    ondblclick={() => openBranchLog(b.name)}
    oncontextmenu={(e) => {
      selectBranch(b.name);
      showBranchContextMenu(e, b.name);
    }}
  >
    {#if hasSiblingFolders}
      <span class="arrow spacer" style="visibility:hidden;pointer-events:none;width:16px;height:16px;min-width:16px;display:inline-flex;flex-shrink:0;"></span>
    {/if}

    <!-- Icon: Favorite Star OR Checkout Yellow OR Branch White -->
    {#if isFav}
      <span
        class="tree-item-icon tree-item-star-slot is-fav"
        title="Favorite"
        style="cursor:pointer;color:#e5a50a;font-size:14px;line-height:1;display:inline-flex;align-items:center;justify-content:center;"
        onclick={(e) => {
          e.stopPropagation();
          toggleBranchFavorite(b.name);
        }}
      >
        ★
      </span>
    {:else if isCur}
      <span class="tree-item-icon">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="display:block;">
          <path fill-rule="evenodd" clip-rule="evenodd" d="M7.70708 2.29289L1.29497 8.705C0.904444 9.09553 0.904444 9.72869 1.29497 10.1192L5.88075 14.705C6.27128 15.0955 6.90444 15.0955 7.29497 14.705L13.7071 8.29289C13.8946 8.10536 14 7.851 14 7.58579V3C14 2.44772 13.5523 2 13 2H8.41418C8.14897 2 7.89461 2.10536 7.70708 2.29289ZM10 8C11.1046 8 12 7.10457 12 6C12 4.89543 11.1046 4 10 4C8.89543 4 8 4.89543 8 6C8 7.10457 8.89543 8 10 8Z" fill="#F2C55C"/>
        </svg>
      </span>
    {:else}
      <span class="tree-item-icon">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="display:block;color:var(--vscode-foreground);">
          <circle cx="4.5" cy="4.5" r="1.8" stroke="currentColor" stroke-width="1.2" fill="none"/>
          <circle cx="10.8" cy="6.2" r="1.8" stroke="currentColor" stroke-width="1.2" fill="none"/>
          <line x1="4.5" y1="6.3" x2="4.5" y2="14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
          <path d="M4.5 9.8H9.3C10.13 9.8 10.8 9.13 10.8 8.3V8.0" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        </svg>
      </span>
    {/if}

    <span
      class="branch-name"
      style="{isCur ? 'font-weight:600;' : ''}overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"
    >
      {b.leafName}
    </span>

    <!-- Tracking Ahead / Behind Badges -->
    {#if b.behind || b.ahead}
      <span class="branch-track" style="margin-left:auto;display:inline-flex;align-items:center;gap:5px;flex-shrink:0;font-size:11px;font-family:var(--vscode-editor-font-family, monospace);">
        {#if b.behind}
          <span
            class="track-badge behind"
            style="color:#58a6ff;display:inline-flex;align-items:center;gap:1px;cursor:default;"
            use:tooltip={{ text: `Behind remote by ${b.behind} commit${b.behind > 1 ? "s" : ""}`, side: "bottom" }}
          >
            ↙ {b.behind}
          </span>
        {/if}
        {#if b.ahead}
          <span
            class="track-badge ahead"
            style="color:#3fb950;display:inline-flex;align-items:center;gap:1px;cursor:default;"
            use:tooltip={{ text: `Ahead of remote by ${b.ahead} commit${b.ahead > 1 ? "s" : ""}`, side: "bottom" }}
          >
            ↗ {b.ahead}
          </span>
        {/if}
      </span>
    {/if}
  </div>
{/snippet}

<!-- SVELTE 5 FOLDER ITEM SNIPPET -->
{#snippet renderFolderItem(subNode: TreeNode, fk: string, isRemoteTree: boolean)}
  {@const defaultCollapsed = !hasCurrentBranchInNode(subNode)}
  {@const isCollapsed = queryTrimmed
    ? (searchFolderCollapseMap[subNode.fullPath] ?? false)
    : (subNode.fullPath in folderCollapseMap ? folderCollapseMap[subNode.fullPath] : defaultCollapsed)}

  <div class="tree-folder">
    <div
      class="tree-folder-header"
      onclick={() => toggleFolder(subNode.fullPath, defaultCollapsed)}
      oncontextmenu={(e) => {
        if (isRemoteTree) {
          showRemoteFolderContextMenu(e, subNode);
        }
      }}
    >
      <span class="arrow">
        {#if isCollapsed}
          <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
            <path d="M6 3.5L10.5 8L6 12.5"/>
          </svg>
        {:else}
          <svg class="tree-arrow-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block;">
            <path d="M3.5 6L8 10.5L12.5 6"/>
          </svg>
        {/if}
      </span>

      <span class="tree-item-icon">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="display:block;">
          <path d="M8.10584 4.34613L8.25344 4.5H8.46667H13C13.8284 4.5 14.5 5.17157 14.5 6V12.1333C14.5 12.9529 13.932 13.5 13.3667 13.5H2.63333C2.06804 13.5 1.5 12.9529 1.5 12.1333V3.86667C1.5 3.04707 2.06804 2.5 2.63333 2.5H6.1217C6.25792 2.5 6.38824 2.55557 6.48253 2.65387L8.10584 4.34613Z" style="fill:color-mix(in srgb, var(--vscode-foreground) 18%, transparent);stroke:var(--vscode-foreground);" stroke-width="1.1"/>
        </svg>
      </span>

      <span class="folder-name" style="color:var(--vscode-foreground);">
        {fk}
      </span>
    </div>

    {#if !isCollapsed}
      <div class="tree-folder-body">
        {@render renderTreeLevel(subNode, isRemoteTree)}
      </div>
    {/if}
  </div>
{/snippet}
