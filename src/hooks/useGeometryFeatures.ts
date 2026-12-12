import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { openRepository, resetDatabase } from "../db/storageRecovery";
import { type DuckDBContext, type FeatureStore } from "../db/createDuckDB";
import { GeometryRepository, PersistenceCheckpointError, type RepositoryActionStatus } from "../db/geometryRepository";
import {
  DEFAULT_LAYER_ID,
  createGeometryFeature,
  type FeatureGeometry,
  type GeometryFeature,
  type JsonValue,
  type Layer,
  type Point2D,
} from "../domain/geometryFeature";
import { simplifyFeatureGeometry, toRenderableStroke } from "../domain/renderableStroke";
import { loadExportFeatureCollection } from "../lib/exportGeometryFeatures";
import { importGeometryFeaturesWithContext } from "../lib/importGeometryFeatures";
import { createPromiseQueue } from "../lib/promiseQueue";
import type { QueryResult } from "../db/queryRuntime";
import { queryResultFeatures } from "../lib/queryResultGeometry";
import { createId } from "../lib/id";
import { layerRenderRank } from "../lib/renderOrder";

export type GeometryType = "line" | "polygon";

export interface CheckpointRecoveryDecision {
  status: RepositoryActionStatus;
  shouldSetWarning: boolean;
}

export const checkpointRecoveryDecision = (
  loaded: boolean,
  expectedGeneration: number,
  currentGeneration: number,
  expectedRepository: GeometryRepository,
  currentRepository: GeometryRepository | null
): CheckpointRecoveryDecision => {
  const recovered = loaded && expectedGeneration === currentGeneration && expectedRepository === currentRepository;
  return recovered
    ? { status: "checkpoint-uncertain", shouldSetWarning: true }
    : { status: "failed", shouldSetWarning: false };
};

export interface StorageStatus {
  opfs: boolean;
  spatial: boolean;
  store: FeatureStore;
  migrationWarning?: string;
  error?: string;
}

export type QueryPromotionResult =
  | { status: "saved"; count: number; layerName: string }
  | { status: "invalid-name" | "empty" | "failed" };

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function useGeometryFeatures(strokeColor: string, strokeWidth: number, simplifyOn: boolean) {
  const closeStorage = useRef<() => Promise<void>>(async () => {});
  const repositoryRef = useRef<GeometryRepository | null>(null);
  const generationRef = useRef(0);
  const queueRef = useRef(createPromiseQueue());
  const [features, setFeatures] = useState<GeometryFeature[]>([]);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [activeLayerId, setActiveLayerId] = useState(DEFAULT_LAYER_ID);
  const [loading, setLoading] = useState(true);
  const [operationNotice, setOperationNotice] = useState<string>();
  const [storageStatus, setStorageStatus] = useState<StorageStatus>({
    opfs: false,
    spatial: false,
    store: "json",
  });

  const loadRepositoryState = useCallback(async (repository: GeometryRepository, generation: number) => {
    const [nextFeatures, nextLayers, nextActiveLayerId] = await Promise.all([
      repository.listFeatures(),
      repository.listLayers(),
      repository.activeLayerId(),
    ]);
    if (generationRef.current !== generation || repositoryRef.current !== repository) return false;
    setFeatures(nextFeatures);
    setLayers(nextLayers);
    setActiveLayerId(nextActiveLayerId);
    setStorageStatus((current) => ({ ...current, error: undefined }));
    return true;
  }, []);

  useEffect(() => {
    const enqueue = queueRef.current;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    let ownedContext: DuckDBContext | null = null;
    let cleanupPromise: Promise<void> | null = null;
    const isCurrent = () => generationRef.current === generation;
    const cleanupContext = () => {
      if (cleanupPromise) return cleanupPromise;
      const context = ownedContext;
      ownedContext = null;
      cleanupPromise = context
        ? context.connection
            .close()
            .catch(() => undefined)
            .then(() => context.db.terminate().catch(() => undefined))
        : Promise.resolve();
      return cleanupPromise;
    };

    closeStorage.current = cleanupContext;
    setLoading(true);
    void enqueue(async () => {
      try {
        const { context, repository, migrationWarning } = await openRepository();
        ownedContext = context;
        if (!isCurrent()) return;

        repositoryRef.current = repository;
        setStorageStatus({ ...context.capabilities, migrationWarning });
        await loadRepositoryState(repository, generation);
      } catch (error) {
        if (isCurrent()) {
          setStorageStatus((current) => ({ ...current, error: errorMessage(error) }));
        }
      } finally {
        if (isCurrent()) setLoading(false);
        else await cleanupContext();
      }
    });

    return () => {
      if (generationRef.current === generation) generationRef.current += 1;
      repositoryRef.current = null;
      void enqueue(cleanupContext);
    };
  }, [loadRepositoryState]);

  const runRepositoryActionResult = useCallback(
    (action: (repository: GeometryRepository) => Promise<void>, onSuccess?: () => void) =>
      queueRef.current<RepositoryActionStatus>(async () => {
        const repository = repositoryRef.current;
        const generation = generationRef.current;
        if (!repository) return "failed";
        setOperationNotice(undefined);
        try {
          await action(repository);
          const loaded = await loadRepositoryState(repository, generation);
          if (!loaded) return "failed";
          onSuccess?.();
          return "saved";
        } catch (error) {
          if (generationRef.current !== generation || repositoryRef.current !== repository) return "failed";
          if (error instanceof PersistenceCheckpointError) {
            let loaded = false;
            try {
              loaded = await loadRepositoryState(repository, generation);
            } catch {
              return "failed";
            }
            const decision = checkpointRecoveryDecision(
              loaded,
              generation,
              generationRef.current,
              repository,
              repositoryRef.current
            );
            if (decision.status !== "checkpoint-uncertain") {
              return "failed";
            }
            setStorageStatus((current) => ({
              ...current,
              migrationWarning: errorMessage(error),
              error: undefined,
            }));
            return "checkpoint-uncertain";
          }
          setStorageStatus((current) => ({ ...current, error: errorMessage(error) }));
          return "failed";
        }
      }),
    [loadRepositoryState]
  );

  const runRepositoryAction = useCallback(
    (action: (repository: GeometryRepository) => Promise<void>, onSuccess?: () => void) =>
      runRepositoryActionResult(action, onSuccess).then((status) => status === "saved"),
    [runRepositoryActionResult]
  );

  const handleRefresh = useCallback(
    () => runRepositoryAction(async () => undefined).then(() => undefined),
    [runRepositoryAction]
  );

  const handleUndo = useCallback(
    () => runRepositoryAction((repository) => repository.deleteLatestFeature()),
    [runRepositoryAction]
  );
  const handleClear = useCallback(
    () => runRepositoryAction((repository) => repository.clearFeatures()),
    [runRepositoryAction]
  );

  const persistStroke = useCallback(
    async (points: Point2D[], geomType: GeometryType) => {
      if (points.length < (geomType === "polygon" ? 3 : 2)) return;
      const geometry: FeatureGeometry = {
        type: geomType === "polygon" ? "Polygon" : "LineString",
        coordinates: points,
      };
      const canonicalGeometry = simplifyOn
        ? simplifyFeatureGeometry(geometry, Math.max(0, Math.min(strokeWidth * 0.3, 3)))
        : simplifyFeatureGeometry(geometry, 0);
      await runRepositoryAction(async (repository) => {
        const layerId = await repository.activeLayerId();
        const feature = createGeometryFeature({
          geometry: canonicalGeometry,
          style: { strokeColor, strokeWidth },
          layerId,
        });
        await repository.insertFeature(feature);
      });
    },
    [runRepositoryAction, simplifyOn, strokeColor, strokeWidth]
  );

  const setActiveLayer = useCallback(
    (layerId: string) => runRepositoryAction((repository) => repository.setActiveLayer(layerId)),
    [runRepositoryAction]
  );

  const setLayerVisibility = useCallback(
    (layerId: string, visible: boolean) =>
      runRepositoryAction((repository) => repository.updateLayer(layerId, { visible })),
    [runRepositoryAction]
  );

  const renameLayer = useCallback(
    (layerId: string, name: string) => runRepositoryAction((repository) => repository.updateLayer(layerId, { name })),
    [runRepositoryAction]
  );

  const reorderLayers = useCallback(
    (layerIds: string[]) => runRepositoryAction((repository) => repository.reorderLayers(layerIds)),
    [runRepositoryAction]
  );

  const deleteLayer = useCallback(
    (layerId: string) => runRepositoryAction((repository) => repository.deleteLayer(layerId)),
    [runRepositoryAction]
  );

  const promoteQueryResult = useCallback(
    async (result: QueryResult, requestedLayerName: string): Promise<QueryPromotionResult> => {
      const layerName = requestedLayerName.trim();
      if (!layerName) return { status: "invalid-name" };
      const layerId = createId();
      const promotedFeatures = queryResultFeatures(result, layerId);
      if (promotedFeatures.length === 0) return { status: "empty" };
      const layer: Layer = {
        id: layerId,
        name: layerName,
        visible: true,
        order: layers.reduce((highest, candidate) => Math.max(highest, candidate.order), -1) + 1,
        createdAt: new Date().toISOString(),
      };
      const saved = await runRepositoryAction((repository) => repository.importGeoJSON([layer], promotedFeatures));
      if (!saved) return { status: "failed" };
      return { status: "saved", count: promotedFeatures.length, layerName };
    },
    [layers, runRepositoryAction]
  );

  const updateStroke = useCallback(
    async (id: string, points: Point2D[]) => {
      const feature = features.find((candidate) => candidate.id === id);
      if (!feature || points.length < (feature.geometry.type === "Polygon" ? 3 : 2)) return;
      const geometry = { type: feature.geometry.type, coordinates: points } as FeatureGeometry;
      await runRepositoryAction((repository) => repository.updateGeometry(id, geometry));
    },
    [features, runRepositoryAction]
  );

  const updateFeatureProperties = useCallback(
    (id: string, properties: Record<string, JsonValue>) =>
      runRepositoryActionResult((repository) => repository.updateProperties(id, properties)),
    [runRepositoryActionResult]
  );

  const handleImportGeoJSON = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      let warnings: string[] = [];
      await runRepositoryAction(
        async (repository) => {
          const imported = await importGeometryFeaturesWithContext(repository, () => file.text());
          warnings = imported.warnings;
        },
        () => {
          if (warnings.length > 0) {
            setOperationNotice(`GeoJSON import: ${warnings.length}件をスキップしました。`);
          }
        }
      );
    },
    [runRepositoryAction]
  );

  const handleExportGeoJSON = useCallback(async () => {
    if (loading || !repositoryRef.current) {
      setStorageStatus((current) => ({
        ...current,
        error: "GeoJSON export is unavailable until storage has loaded.",
      }));
      return;
    }
    let url: string | undefined;
    let anchor: HTMLAnchorElement | undefined;
    setOperationNotice(undefined);
    try {
      const collection = await queueRef.current(async () => {
        const repository = repositoryRef.current;
        const generation = generationRef.current;
        if (!repository) throw new Error("GeoJSON export is unavailable until storage has loaded.");
        const exported = await loadExportFeatureCollection(repository);
        if (repositoryRef.current !== repository || generationRef.current !== generation) {
          throw new Error("GeoJSON export was cancelled because storage changed.");
        }
        return exported;
      });
      const blob = new Blob([JSON.stringify(collection, null, 2)], {
        type: "application/geo+json",
      });
      url = URL.createObjectURL(blob);
      anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `strokes-${new Date().toISOString().slice(0, 10)}.geojson`;
      document.body.appendChild(anchor);
      anchor.click();
    } catch (error) {
      if (repositoryRef.current) {
        setStorageStatus((current) => ({ ...current, error: `GeoJSON export failed: ${errorMessage(error)}` }));
      }
    } finally {
      anchor?.remove();
      if (url) URL.revokeObjectURL(url);
    }
  }, [loading]);

  const strokes = useMemo(() => {
    const layerOrder = new Map(layers.map((layer, index) => [layer.id, { visible: layer.visible, index }]));
    return features
      .filter((feature) => layerOrder.get(feature.layerId)?.visible !== false)
      .sort(
        (left, right) =>
          (layerOrder.get(left.layerId)?.index ?? Number.MAX_SAFE_INTEGER) -
          (layerOrder.get(right.layerId)?.index ?? Number.MAX_SAFE_INTEGER)
      )
      .map((feature) => {
        const index = layerOrder.get(feature.layerId)?.index;
        return toRenderableStroke(feature, index === undefined ? undefined : layerRenderRank(index, layers.length));
      });
  }, [features, layers]);
  const canExport = !loading && repositoryRef.current !== null;

  return {
    resetStorage: async () => {
      if (
        loading ||
        !window.confirm(
          "このアプリの保存済み図形とレイヤー、一時データをすべて削除して再読み込みします。元に戻せません。続行しますか？"
        )
      )
        return;
      setLoading(true);
      await queueRef.current(async () => {
        repositoryRef.current = null;
        await closeStorage.current();
        try {
          await resetDatabase();
        } catch (error) {
          window.alert("DBの初期化に失敗しました。他のタブを閉じて再試行してください。\n" + errorMessage(error));
        }
        window.location.reload();
      });
    },
    features,
    layers,
    activeLayerId,
    loading,
    operationNotice,
    canExport,
    storageStatus,
    strokes,
    persistStroke,
    setActiveLayer,
    setLayerVisibility,
    renameLayer,
    reorderLayers,
    deleteLayer,
    promoteQueryResult,
    updateStroke,
    updateFeatureProperties,
    handleUndo,
    handleClear,
    handleRefresh,
    handleImportGeoJSON,
    handleExportGeoJSON,
  };
}
