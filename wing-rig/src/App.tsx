import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { AlertTriangle, Lock, RefreshCw, X } from 'lucide-react';
import { useRigStore } from './store/useRigStore';
import { useLiveBridge } from './store/useLiveBridge';
import { useTheme } from './store/useTheme';
import { TopBar } from './components/TopBar';
import { SystemCanvas } from './components/canvas/SystemCanvas';
import { SideInspector } from './components/inspector/SideInspector';
import { MobileBottomSheet } from './components/inspector/MobileBottomSheet';
import { useIsDesktopViewport, type SheetDetent } from './components/inspector/mobileSheet';
import { countRigPhantomChannels } from './components/inspector/inspectorHelpers';
import { AddGearModal } from './components/inspector/AddGearModal';
import { SnapImportModal } from './components/import/SnapImportModal';
import { ShareRigModal } from './components/share/ShareRigModal';
import { PrintView } from './components/print/PrintView';
import { PatchStudio } from './components/patch/PatchStudio';
import { ConsoleStripsView } from './components/strips/ConsoleStripsView';
import { RigDiffView } from './components/diff/RigDiffView';
import { RigLibraryModal } from './components/library/RigLibraryModal';
import { LiveBridgeModal } from './components/live/LiveBridgeModal';
import { ActivityFeedDrawer } from './components/live/ActivityFeedDrawer';
import { PROTOCOL_META, resolveNodeName, resolveTrunkName } from './schema/helpers';
import type { RigDocument, SearchHit, TraceTarget } from './schema/rig';

export function App() {
  const store = useRigStore();
  const { isDark, toggleTheme } = useTheme();
  const isDesktop = useIsDesktopViewport(1024);
  const mainCanvasRef = useRef<HTMLElement>(null);

  const [mobileDetent, setMobileDetent] = useState<SheetDetent>(() =>
    store.inspectorCollapsed ? 'peek' : 'half',
  );
  const [snapModalOpen, setSnapModalOpen] = useState(false);
  const [snapTargetConsoleId, setSnapTargetConsoleId] = useState<string | undefined>(undefined);
  const [addGearModalOpen, setAddGearModalOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [libraryModalOpen, setLibraryModalOpen] = useState(false);
  const [liveModalOpen, setLiveModalOpen] = useState(false);
  const [activityDrawerOpen, setActivityDrawerOpen] = useState(false);
  const [compareProfileId, setCompareProfileId] = useState<string | null>(null);

  const lastBridgeRigStampRef = useRef<string | null>(null);

  const handleReceiveLiveRig = useCallback(
    (incomingRig: RigDocument) => {
      lastBridgeRigStampRef.current = incomingRig.updatedAt;
      store.applyLiveRig(incomingRig);
    },
    [store.applyLiveRig],
  );

  const live = useLiveBridge({
    disabled: store.lockedReadOnly,
    onReceiveRig: handleReceiveLiveRig,
  });

  // Sync Layer 2 edits (annotations, manual gear, canvas layout) back to the shared LAN bridge store
  useEffect(() => {
    if (live.connectionState !== 'connected' || store.lockedReadOnly || !store.editMode) return;
    if (store.committedRig.updatedAt === lastBridgeRigStampRef.current) return;

    const timer = window.setTimeout(() => {
      lastBridgeRigStampRef.current = store.committedRig.updatedAt;
      live.publishLayer2Rig(store.committedRig);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    live.connectionState,
    live.publishLayer2Rig,
    store.lockedReadOnly,
    store.editMode,
    store.committedRig,
  ]);

  const boundConsoleCount = live.health?.consoles.length ?? 0;
  const liveConsoleCount =
    live.health?.consoles.filter((c) => c.state === 'live').length ?? 0;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = store.lockedReadOnly
      ? `${store.rig.name} (Read-Only) — WING Rig Visualizer`
      : `${store.rig.name} — WING Rig Visualizer`;
  }, [store.rig.name, store.lockedReadOnly]);

  const openSnapModal = (targetConsoleId?: string) => {
    if (store.lockedReadOnly) return;
    setSnapTargetConsoleId(targetConsoleId);
    setSnapModalOpen(true);
  };

  const handleSelectNode = (id: string) => {
    store.selectNode(id);
    if (!isDesktop) {
      setMobileDetent((cur) => (cur === 'peek' ? 'half' : cur));
    }
  };

  const handleSelectTrunk = (id: string) => {
    store.selectTrunk(id);
    if (!isDesktop) {
      setMobileDetent((cur) => (cur === 'peek' ? 'half' : cur));
    }
  };

  const handleSelectSearchHit = (hit: SearchHit) => {
    if (hit.trunkId) {
      store.selectTrunk(hit.trunkId);
    } else {
      store.selectNode(hit.nodeId);
    }
    store.runTrace(hit.traceTarget);
    if (!isDesktop) {
      setMobileDetent('half');
    }
  };

  const handleTraceOnSchematic = (target: TraceTarget) => {
    store.traceOnSchematic(target);
    if (!isDesktop) {
      setMobileDetent('half');
    }
  };

  const handleCompareFromLibrary = (profileId: string) => {
    setCompareProfileId(profileId);
    store.setView('diff');
  };

  const auditAlertCount = store.auditIssues.filter((i) => i.severity !== 'info').length;

  const mobileSheetSummary = useMemo(() => {
    const { rig, selection } = store;
    if (selection?.type === 'node') {
      const node = rig.nodes.find((n) => n.id === selection.id);
      if (node) {
        const ioCount = node.portGroups.reduce((sum, pg) => sum + pg.channels.length, 0);
        const stripCount = node.channelStrips?.length ?? 0;
        const busCount = node.mixBuses.length;
        const parts = [`${ioCount} I/O`];
        if (stripCount > 0) parts.push(`${stripCount} Strips`);
        if (busCount > 0) parts.push(`${busCount} Buses`);
        if (parts.length === 1 && node.model) parts.push(node.model);
        return {
          title: resolveNodeName(rig, node),
          subtitle: parts.join(' · '),
          hasSelection: true,
        };
      }
    }
    if (selection?.type === 'trunk') {
      const trunk = rig.trunks.find((t) => t.id === selection.id);
      if (trunk) {
        const proto = PROTOCOL_META[trunk.protocol];
        const countStr = trunk.returnChannels.length
          ? `${trunk.channels.length}↔${trunk.returnChannels.length} ch`
          : `${trunk.channels.length} ch`;
        return {
          title: resolveTrunkName(rig, trunk),
          subtitle: `${proto.shortLabel} · ${countStr}`,
          hasSelection: true,
        };
      }
    }
    const phantomCount = countRigPhantomChannels(rig);
    return {
      title: 'Rig Overview',
      subtitle: `${rig.nodes.length} devices · ${rig.trunks.length} trunks${phantomCount > 0 ? ` · ⚡${phantomCount}× 48V` : ''}`,
      hasSelection: false,
    };
  }, [store.rig, store.selection]);

  const inspectorElement = (
    <SideInspector
      rig={store.rig}
      auditIssues={store.auditIssues}
      lockedReadOnly={store.lockedReadOnly}
      editMode={store.editMode}
      isDark={isDark}
      selection={store.selection}
      trace={store.trace}
      mobileSheetMode={!isDesktop}
      mobileDetent={!isDesktop ? mobileDetent : undefined}
      onChangeMobileDetent={!isDesktop ? setMobileDetent : undefined}
      onSelectNode={handleSelectNode}
      onSelectTrunk={handleSelectTrunk}
      onClearSelection={store.clearSelection}
      onClearTrace={store.clearTrace}
      onCollapse={() => {
        if (isDesktop) {
          store.setInspectorCollapsed(true);
        } else {
          setMobileDetent('peek');
        }
      }}
      onRunTrace={store.runTrace}
      onTraceOnSchematic={handleTraceOnSchematic}
      onPatchHere={store.lockedReadOnly ? undefined : store.openPatchHere}
      onUpdateNodeAnnotation={store.updateNodeAnnotation}
      onUpdateTrunkAnnotation={store.updateTrunkAnnotation}
      onUpdateChannelAnnotation={store.updateChannelAnnotation}
      onUpdateBusAnnotation={store.updateBusAnnotation}
      onDismissOrphan={store.dismissOrphan}
      onDeleteManualNode={store.deleteManualNode}
      onDeleteManualTrunk={store.deleteManualTrunk}
      onOpenSnapImport={() => openSnapModal()}
      onResetDemo={store.resetToDemoRig}
    />
  );

  return (
    <div className="flex h-dvh print:h-auto flex-col bg-[#f3f5f8] text-slate-900 dark:bg-[#090d14] dark:text-slate-100">
      <TopBar
        rig={store.rig}
        lockedReadOnly={store.lockedReadOnly}
        shareSource={store.shareSource}
        editMode={store.editMode}
        view={store.view}
        isDark={isDark}
        inspectorCollapsed={store.inspectorCollapsed}
        stagedCount={store.stagedPatches.length}
        auditAlertCount={auditAlertCount}
        diffCount={store.baselineDiff.totalChanges}
        libraryCount={Math.max(1, store.librarySummaries.length)}
        liveConnectionState={live.connectionState}
        liveMode={live.health?.mode}
        liveControlMode={live.controlMode}
        liveReadOnlyEnforced={live.session.readOnlyEnforced}
        livePinConfigured={live.session.pinConfigured}
        liveArmed={live.session.armed}
        liveConsoleCount={liveConsoleCount}
        boundConsoleCount={boundConsoleCount}
        liveAuditCount={live.auditEntries.length}
        activityDrawerOpen={activityDrawerOpen}
        onToggleTheme={toggleTheme}
        onToggleInspector={store.toggleInspectorCollapsed}
        onToggleEditMode={() => store.setEditMode(!store.editMode)}
        onUpdateRigName={(name) => store.updateRigMeta({ name })}
        onToggleView={store.setView}
        onOpenLibrary={() => {
          if (!store.lockedReadOnly) setLibraryModalOpen(true);
        }}
        onOpenLiveBridge={() => {
          if (!store.lockedReadOnly) setLiveModalOpen(true);
        }}
        onToggleActivityDrawer={() => {
          if (!store.lockedReadOnly) setActivityDrawerOpen((open) => !open);
        }}
        onSetControlMode={live.setControlMode}
        onSetupPin={live.setupPin}
        onOpenSnapImport={() => openSnapModal()}
        onOpenAddGear={() => {
          if (!store.lockedReadOnly) setAddGearModalOpen(true);
        }}
        onOpenShare={() => {
          if (!store.lockedReadOnly) setShareModalOpen(true);
        }}
        onExportRigJson={store.exportRigJson}
        onImportRigJson={store.importRigJson}
        onSelectSearchHit={handleSelectSearchHit}
      />

      {store.hasBuiltinUpdate && (
        <div className="no-print flex flex-wrap items-center justify-between gap-2 border-b border-sky-300 dark:border-sky-800/80 bg-sky-50 dark:bg-sky-950/70 px-3.5 py-2 text-xs text-sky-950 dark:text-sky-100">
          <div className="flex items-center gap-2 min-w-0">
            <RefreshCw className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
            <span className="leading-snug">
              <strong className="font-semibold">Updated Monitor Rig available:</strong> adds{' '}
              <span className="font-mono font-semibold">Midas DL32 (B)</span> on{' '}
              <span className="font-mono font-semibold">AES50-B</span> →{' '}
              <span className="font-mono font-semibold">IEM Rack</span> (Bus 13–16: Vox 6, Vox 7, Bus 15–16)
              and updated preamp/strip routing. Your browser is currently showing an earlier cached copy.
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={store.applyBuiltinRigUpdate}
              className="rounded-[2px] bg-sky-600 hover:bg-sky-700 dark:bg-sky-500 dark:hover:bg-sky-400 px-2.5 py-1 font-semibold text-white dark:text-slate-950 cursor-pointer transition-colors"
            >
              Update Rig (Keep My Notes)
            </button>
            <button
              type="button"
              onClick={store.resetToDemoRig}
              className="rounded-[2px] border border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 px-2.5 py-1 font-semibold text-sky-900 dark:text-sky-200 hover:bg-sky-100 dark:hover:bg-slate-800 cursor-pointer transition-colors"
            >
              Load Fresh Default
            </button>
            <button
              type="button"
              aria-label="Dismiss update banner"
              onClick={store.dismissBuiltinUpdate}
              className="rounded-[2px] p-1 text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/60 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {store.sharedLoading ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <div className="flex items-center gap-2.5 rounded-[2px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111827] px-4 py-3 text-xs font-mono text-slate-700 dark:text-slate-200 shadow-xs">
            <Lock className="w-4 h-4 text-sky-600 dark:text-sky-400 animate-pulse" />
            <span>Loading shared read-only rig...</span>
          </div>
        </main>
      ) : store.sharedLoadError ? (
        <main className="flex flex-1 items-center justify-center p-6">
          <div className="max-w-md w-full rounded-[2px] border border-rose-300 dark:border-rose-800/80 bg-white dark:bg-[#111827] p-5 shadow-sm space-y-3">
            <div className="flex items-center gap-2 text-rose-700 dark:text-rose-400">
              <AlertTriangle className="w-5 h-5 shrink-0" />
              <h2 className="font-display text-sm font-bold">Unable to Open Shared Rig Link</h2>
            </div>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {store.sharedLoadError}
            </p>
            <div className="rounded-[2px] border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0b111d] px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400">
              Your browser&apos;s own saved rig data was not modified.
            </div>
          </div>
        </main>
      ) : store.view === 'print' ? (
        <main className="flex-1 overflow-y-auto">
          <PrintView rig={store.rig} onBack={() => store.setView('canvas')} />
        </main>
      ) : store.view === 'strips' ? (
        <main className="no-print flex-1 overflow-y-auto">
          <ConsoleStripsView
            rig={store.rig}
            lockedReadOnly={store.lockedReadOnly}
            liveConnected={live.connectionState === 'connected'}
            metersSubscribed={live.metersSubscribed}
            metersByConsole={live.metersByConsole}
            onSubscribeMeters={live.subscribeMeters}
            onUnsubscribeMeters={live.unsubscribeMeters}
            onTraceOnSchematic={handleTraceOnSchematic}
            onPatchHere={store.lockedReadOnly ? undefined : store.openPatchHere}
          />
        </main>
      ) : !store.lockedReadOnly && store.view === 'diff' ? (
        <main className="flex-1 overflow-y-auto print:overflow-visible">
          <RigDiffView
            activeRig={store.rig}
            baselineRig={store.baselineRig}
            baselineMetas={store.baselineMetas}
            libraryEntries={store.libraryEntries}
            activeProfileId={store.activeProfileId}
            initialCompareProfileId={compareProfileId}
            onClearInitialCompare={() => setCompareProfileId(null)}
            onMarkCurrentAsBaseline={store.markCurrentAsBaseline}
            onTraceOnSchematic={handleTraceOnSchematic}
          />
        </main>
      ) : !store.lockedReadOnly && store.view === 'patch' ? (
        <main className="no-print flex-1 overflow-y-auto">
          <PatchStudio
            rig={store.rig}
            committedRig={store.committedRig}
            baselines={store.baselineMetas}
            stagedPatches={store.stagedPatches}
            linkConfig={store.linkConfig}
            auditIssues={store.auditIssues}
            patchUnlocked={store.patchUnlocked}
            live={live}
            onOpenLiveBridge={() => setLiveModalOpen(true)}
            prefillIntent={store.patchPrefill}
            onClearPrefill={store.clearPatchPrefill}
            onTogglePatchUnlocked={() => store.setPatchUnlocked(!store.patchUnlocked)}
            onUpdateLinkConfig={store.updateLinkConfig}
            onStagePatches={store.stagePatches}
            onRemoveStagedPatch={store.removeStagedPatch}
            onUndoLastStagedPatch={store.undoLastStagedPatch}
            onDiscardStagedPatches={store.discardStagedPatches}
            onExportPatchedSnap={store.exportPatchedSnap}
            onCommitConsoleBaseline={store.commitConsoleBaseline}
            onOpenSnapImport={(cid) => openSnapModal(cid)}
            onTraceOnSchematic={handleTraceOnSchematic}
          />
        </main>
      ) : (
        <main
          ref={mainCanvasRef}
          className={`no-print flex min-h-0 flex-1 overflow-hidden ${
            isDesktop ? 'flex-row' : 'relative flex-col'
          }`}
        >
          <div className="relative min-h-0 flex-1">
            <ReactFlowProvider>
              <SystemCanvas
                rig={store.rig}
                editMode={store.editMode}
                isDark={isDark}
                inspectorCollapsed={store.inspectorCollapsed}
                hideTraceBanner={!isDesktop && mobileDetent === 'full'}
                selection={store.selection}
                trace={store.trace}
                onSelectNode={handleSelectNode}
                onSelectTrunk={handleSelectTrunk}
                onClearSelection={store.clearSelection}
                onClearTrace={store.clearTrace}
                onNodePositionChange={store.updateNodePosition}
                onExpandInspector={() => store.setInspectorCollapsed(false)}
              />
            </ReactFlowProvider>
          </div>

          {isDesktop ? (
            !store.inspectorCollapsed && (
              <div className="h-auto w-[410px] xl:w-[440px] shrink-0 overflow-hidden">
                {inspectorElement}
              </div>
            )
          ) : (
            <MobileBottomSheet
              detent={mobileDetent}
              onDetentChange={setMobileDetent}
              title={mobileSheetSummary.title}
              subtitle={mobileSheetSummary.subtitle}
              hasSelection={mobileSheetSummary.hasSelection}
              onClearSelection={store.clearSelection}
              containerRef={mainCanvasRef}
            >
              {inspectorElement}
            </MobileBottomSheet>
          )}
        </main>
      )}

      {!store.lockedReadOnly && snapModalOpen && (
        <SnapImportModal
          rig={store.rig}
          initialTargetConsoleId={snapTargetConsoleId}
          onClose={() => {
            setSnapModalOpen(false);
            setSnapTargetConsoleId(undefined);
          }}
          onApplyMerge={(parsed, targetConsoleId, rawSnapJson) => {
            store.applySnapshot(parsed, targetConsoleId, rawSnapJson);
          }}
        />
      )}

      {!store.lockedReadOnly && addGearModalOpen && (
        <AddGearModal
          rig={store.rig}
          onClose={() => setAddGearModalOpen(false)}
          onAddNode={store.addManualNode}
          onAddTrunk={store.addManualTrunk}
        />
      )}

      {!store.lockedReadOnly && shareModalOpen && (
        <ShareRigModal
          rig={store.rig}
          stagedCount={store.stagedPatches.length}
          onClose={() => setShareModalOpen(false)}
        />
      )}

      {!store.lockedReadOnly && libraryModalOpen && (
        <RigLibraryModal
          entries={store.libraryEntries}
          summaries={store.librarySummaries}
          activeProfileId={store.activeProfileId}
          onClose={() => setLibraryModalOpen(false)}
          onSwitchProfile={store.switchProfile}
          onDuplicateProfile={store.duplicateProfile}
          onCreateNewProfile={store.createNewProfile}
          onUpdateProfileMeta={store.updateProfileMeta}
          onDeleteProfile={store.deleteProfile}
          onExportBundle={store.exportProfileBundle}
          onImportBundleOrRig={store.importProfileBundleOrRig}
          onCompareProfile={handleCompareFromLibrary}
        />
      )}
      {!store.lockedReadOnly && liveModalOpen && (
        <LiveBridgeModal
          rig={store.rig}
          live={live}
          onClose={() => setLiveModalOpen(false)}
        />
      )}
      {!store.lockedReadOnly && activityDrawerOpen && live.connectionState === 'connected' && (
        <ActivityFeedDrawer
          rig={store.rig}
          live={live}
          onClose={() => setActivityDrawerOpen(false)}
        />
      )}
    </div>
  );
}

export default App;
