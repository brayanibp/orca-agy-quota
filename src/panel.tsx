import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  KeyValue,
  Progress,
  RelativeTime,
  Row,
  Separator,
  Skeleton,
  Spinner,
  Stack,
  Text,
  atom,
  plugin,
  read,
  set,
  type KeyValueItem,
  type PanelContext
} from 'orca'
import type {
  PassiveCaptureStatus,
  QuotaBucket,
  QuotaSnapshot,
  QuotaState,
  WatchBridgeStatus
} from './protocol'
import {
  GEMINI_BUCKETS,
  THIRD_PARTY_BUCKETS,
  clampFraction,
  computeTone,
  fractionToRemainingPct,
  fractionToUsedPct,
  getExtraBuckets,
  getModelDisplayName,
  parseResetTimeMs,
  toneForFraction,
  type BucketDescriptor
} from './quota'

const loadingAtom = atom<boolean>(true)
const stateAtom = atom<QuotaState | null>(null)
const requestingAtom = atom<boolean>(false)
const localErrorAtom = atom<string | null>(null)
const cooldownNoticeAtom = atom<{ until: number; retryAfterSec: number } | null>(null)

let cooldownClearTimer: ReturnType<typeof setTimeout> | null = null

function clearCooldownTimer(): void {
  if (cooldownClearTimer !== null) {
    clearTimeout(cooldownClearTimer)
    cooldownClearTimer = null
  }
}

function scheduleCooldownExpiry(until: number | null): void {
  clearCooldownTimer()
  if (until === null) return
  const remaining = until - Date.now()
  if (remaining <= 0) {
    set(cooldownNoticeAtom, null)
    return
  }
  cooldownClearTimer = setTimeout(() => {
    cooldownClearTimer = null
    set(cooldownNoticeAtom, null)
    const current = read(stateAtom)
    if (current && current.cooldownUntil !== null && current.cooldownUntil <= Date.now()) {
      set(stateAtom, { ...current, cooldownUntil: null })
    }
  }, remaining + 50)
}

export function setup(ctx: PanelContext): () => void {
  set(loadingAtom, true)
  set(localErrorAtom, null)
  set(cooldownNoticeAtom, null)
  set(requestingAtom, false)

  const sub = plugin.on('quota.updated', (next) => {
    set(stateAtom, next)
    set(loadingAtom, false)
    if (next.lastError) {
      set(localErrorAtom, null)
    }
    if (next.cooldownUntil !== null && next.cooldownUntil > Date.now()) {
      scheduleCooldownExpiry(next.cooldownUntil)
    }
  })
  ctx.subscriptions.push(sub)

  void plugin
    .request('quota.get', undefined, { signal: ctx.signal })
    .then((initial) => {
      if (ctx.signal.aborted) return
      set(stateAtom, initial)
      set(loadingAtom, false)
      scheduleCooldownExpiry(initial.cooldownUntil)
    })
    .catch((err: unknown) => {
      if (ctx.signal.aborted) return
      const msg = err instanceof Error ? err.message : String(err)
      set(localErrorAtom, `No se pudo leer el estado de cuota: ${msg}`)
      set(loadingAtom, false)
    })

  return () => {
    clearCooldownTimer()
  }
}

async function handleManualRefresh(): Promise<void> {
  if (read(requestingAtom)) return
  set(requestingAtom, true)
  set(localErrorAtom, null)

  try {
    const result = await plugin.request('quota.refresh', undefined, { timeoutMs: 25_000 })
    set(stateAtom, result.state)

    if (result.status === 'cooldown') {
      const retryAfterMs = result.retryAfterMs ?? 0
      const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
      const until = result.state.cooldownUntil ?? Date.now() + retryAfterMs
      set(cooldownNoticeAtom, { until, retryAfterSec })
      scheduleCooldownExpiry(until)
    } else if (result.status === 'updated') {
      set(cooldownNoticeAtom, null)
      scheduleCooldownExpiry(result.state.cooldownUntil)
    } else if (result.status === 'error' && result.error && !result.state.lastError) {
      set(localErrorAtom, result.error)
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    set(localErrorAtom, `Error al refrescar cuota: ${msg}`)
  } finally {
    set(requestingAtom, false)
  }
}

function BucketRow(props: {
  label: string
  bucket: QuotaBucket
  updatedAt: number
}) {
  const frac = clampFraction(props.bucket.remaining_fraction)
  if (frac === null) return null

  const remainingPct = fractionToRemainingPct(frac)
  const usedPct = fractionToUsedPct(frac)
  const tone = toneForFraction(frac)
  const resetAtMs = parseResetTimeMs(props.bucket, props.updatedAt)

  return (
    <Box gap="xs" paddingY="xs">
      <Row justify="between" align="center" gap="sm">
        <Text weight="medium" size="sm">
          {props.label}
        </Text>
        <Badge tone={tone}>{`${remainingPct}% restante`}</Badge>
      </Row>
      <Progress label={`${props.label} restante`} labelHidden value={remainingPct} />
      <Row justify="between" align="center" gap="sm" wrap>
        <Text size="xs" muted>
          {`${usedPct}% usado`}
        </Text>
        {resetAtMs !== null ? (
          <Text size="xs" muted>
            {'Reinicia '}
            <RelativeTime at={resetAtMs} format="long" muted />
          </Text>
        ) : null}
      </Row>
    </Box>
  )
}

function ModelGroupCard(props: {
  title: string
  descriptors: readonly BucketDescriptor[]
  snapshot: QuotaSnapshot
}) {
  const present = props.descriptors
    .map((desc) => ({ desc, bucket: props.snapshot.quota[desc.key] }))
    .filter(
      (entry): entry is { desc: BucketDescriptor; bucket: QuotaBucket } =>
        Boolean(entry.bucket) &&
        !entry.bucket!.disabled &&
        clampFraction(entry.bucket!.remaining_fraction) !== null
    )

  if (present.length === 0) return null

  return (
    <Card title={props.title}>
      <Stack gap="sm">
        {present.map(({ desc, bucket }, index) => (
          <Stack key={desc.key} gap="xs">
            {index > 0 ? <Separator /> : null}
            <BucketRow label={desc.label} bucket={bucket} updatedAt={props.snapshot.updatedAt} />
          </Stack>
        ))}
      </Stack>
    </Card>
  )
}

function AccountSummary(props: { snapshot: QuotaSnapshot }) {
  const items: KeyValueItem[] = []
  if (props.snapshot.email) {
    items.push({ label: 'Cuenta', value: props.snapshot.email })
  }
  if (props.snapshot.plan_tier) {
    items.push({ label: 'Plan', value: props.snapshot.plan_tier })
  }
  const modelName = getModelDisplayName(props.snapshot.model)
  if (modelName) {
    items.push({ label: 'Modelo', value: modelName })
  }
  if (props.snapshot.version) {
    items.push({ label: 'AGY CLI', value: props.snapshot.version, code: true })
  }

  return (
    <Card title="Sesión">
      <Stack gap="sm">
        {items.length > 0 ? <KeyValue label="Información de la cuenta" items={items} /> : null}
        <Row justify="between" align="center" gap="sm" wrap>
          <Text size="xs" muted>
            {'Última captura: '}
            <RelativeTime at={props.snapshot.updatedAt} format="long" muted />
          </Text>
          <Badge tone={computeTone(props.snapshot)}>
            {computeTone(props.snapshot) === 'success'
              ? 'Saludable'
              : computeTone(props.snapshot) === 'warning'
                ? 'Atención'
                : computeTone(props.snapshot) === 'danger'
                  ? 'Cuota baja'
                  : 'Sin datos'}
          </Badge>
        </Row>
      </Stack>
    </Card>
  )
}

function passiveCaptureCopy(status: PassiveCaptureStatus): {
  badgeText: string
  badgeTone: 'success' | 'warning' | 'neutral'
  detail: string
} {
  if (status.configured) {
    return {
      badgeText: 'Activa',
      badgeTone: 'success',
      detail: status.stackWithDefault
        ? 'statusLine captura la cuota automáticamente al usar agy (junto a la barra por defecto).'
        : 'statusLine captura la cuota automáticamente al usar agy.'
    }
  }
  switch (status.reason) {
    case 'missing_settings':
      return {
        badgeText: 'No configurada',
        badgeTone: 'warning',
        detail: 'No se encontró settings.json de Antigravity CLI. Ejecuta ./install.sh para activar la captura pasiva.'
      }
    case 'no_statusline':
      return {
        badgeText: 'No configurada',
        badgeTone: 'warning',
        detail: 'settings.json no tiene statusLine configurado. Ejecuta ./install.sh para activar la captura pasiva.'
      }
    case 'other_statusline':
      return {
        badgeText: 'Personalizada',
        badgeTone: 'neutral',
        detail: `Hay otro comando statusLine configurado (${status.command ?? 'desconocido'}). La captura automática no está enlazada.`
      }
    case 'disabled':
      return {
        badgeText: 'Desactivada',
        badgeTone: 'warning',
        detail: 'statusLine apunta a agy-quota-capture.sh pero tiene enabled: false en settings.json.'
      }
    case 'invalid_json':
      return {
        badgeText: 'JSON inválido',
        badgeTone: 'warning',
        detail: 'No se pudo leer settings.json de Antigravity CLI (JSON inválido).'
      }
    default:
      return {
        badgeText: 'No configurada',
        badgeTone: 'warning',
        detail: 'Ejecuta ./install.sh para configurar la captura pasiva.'
      }
  }
}

function PassiveCaptureCard(props: { status: PassiveCaptureStatus }) {
  const copy = passiveCaptureCopy(props.status)
  return (
    <Card title="Captura pasiva (statusLine)">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="sm">
          <Text size="sm" weight="medium">
            Hook oficial de agy
          </Text>
          <Badge tone={copy.badgeTone}>{copy.badgeText}</Badge>
        </Row>
        <Text size="xs" muted>
          {copy.detail}
        </Text>
        {!props.status.configured ? (
          <Text size="xs" muted>
            {'Archivo: '}
            <Code>{props.status.settingsPath}</Code>
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

function WatchBridgeCard(props: { status: WatchBridgeStatus }) {
  const { configured, enabled, lastSyncedAt, lastError } = props.status
  const isConnected = configured && enabled

  const badgeTone: 'success' | 'warning' | 'neutral' = isConnected
    ? lastError
      ? 'warning'
      : 'success'
    : 'neutral'
  const badgeText = isConnected
    ? lastError
      ? 'Error de sincronización'
      : 'Conectado'
    : configured
      ? 'Desactivado'
      : 'No configurado (opcional)'

  return (
    <Card title="Watch Bridge">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="sm">
          <Text size="sm" weight="medium">
            Apple Watch / alertas
          </Text>
          <Badge tone={badgeTone}>{badgeText}</Badge>
        </Row>
        {isConnected ? (
          <>
            {lastError ? (
              <Text size="xs" muted>
                {`Último error: ${lastError}`}
              </Text>
            ) : null}
            {lastSyncedAt !== null ? (
              <Text size="xs" muted>
                {'Última sincronización: '}
                <RelativeTime at={lastSyncedAt} format="long" muted />
              </Text>
            ) : (
              <Text size="xs" muted>
                Esperando próxima captura para sincronizar.
              </Text>
            )}
          </>
        ) : configured ? (
          <Text size="xs" muted>
            Sincronización pausada en watch-sync.json (sin tráfico de red).
          </Text>
        ) : (
          <Text size="xs" muted>
            Opcional: 100% local por defecto. Configura watch-bridge/setup-sync.sh para Apple Watch y alertas.
          </Text>
        )}
      </Stack>
    </Card>
  )
}

export default function AgyQuotaPanel() {
  const loading = read(loadingAtom)
  const state = read(stateAtom)
  const requesting = read(requestingAtom)
  const localError = read(localErrorAtom)
  const cooldownNotice = read(cooldownNoticeAtom)

  const isRefreshing = requesting || Boolean(state?.refreshing)
  const activeError = localError ?? state?.lastError ?? null
  const cooldownUntil =
    state?.cooldownUntil !== null && state?.cooldownUntil !== undefined && state.cooldownUntil > Date.now()
      ? state.cooldownUntil
      : null

  const snapshot = state?.snapshot ?? null
  const extraBuckets = getExtraBuckets(snapshot)
  const hasAnyReadableBucket =
    snapshot !== null &&
    Object.values(snapshot.quota).some(
      (b) => !b.disabled && clampFraction(b.remaining_fraction) !== null
    )

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm">
        <Heading level={2}>AGY Quota</Heading>
        <Button
          icon="refresh"
          size="sm"
          variant="outline"
          disabled={isRefreshing}
          tooltip="Ejecuta una lectura manual única de agy sin modificar settings.json"
          onPress={() => {
            void handleManualRefresh()
          }}
        >
          {isRefreshing ? 'Refrescando…' : 'Refrescar'}
        </Button>
      </Row>

      {isRefreshing ? (
        <Row gap="xs" align="center">
          <Spinner label="Consultando cuota de Antigravity CLI…" />
          <Text size="xs" muted>
            Consultando cuota con agy…
          </Text>
        </Row>
      ) : null}

      {cooldownNotice ? (
        <Callout tone="warning" title="Espera antes de volver a refrescar" icon="warning">
          <Text size="xs">
            {`Límite de refresco manual activo (${cooldownNotice.retryAfterSec}s restantes). Disponible `}
            <RelativeTime at={cooldownNotice.until} format="long" />
            {'.'}
          </Text>
        </Callout>
      ) : cooldownUntil !== null ? (
        <Text size="xs" muted>
          {'Próximo refresco manual disponible '}
          <RelativeTime at={cooldownUntil} format="long" muted />
          {'.'}
        </Text>
      ) : null}

      {activeError ? (
        <Callout tone="danger" title="Error al refrescar cuota" icon="error">
          <Text size="xs">{activeError}</Text>
        </Callout>
      ) : null}

      {loading ? (
        <Stack gap="sm">
          <Skeleton shape="block" label="Cargando cuota de AGY" />
          <Skeleton shape="text" lines={3} label="Cargando ventanas de cuota" />
        </Stack>
      ) : snapshot && hasAnyReadableBucket ? (
        <Stack gap="md">
          <AccountSummary snapshot={snapshot} />
          <ModelGroupCard
            title="Gemini"
            descriptors={GEMINI_BUCKETS}
            snapshot={snapshot}
          />
          <ModelGroupCard
            title="Claude / GPT"
            descriptors={THIRD_PARTY_BUCKETS}
            snapshot={snapshot}
          />
          {extraBuckets.length > 0 ? (
            <Card title="Otras cuotas">
              <Stack gap="sm">
                {extraBuckets.map(({ key, bucket }, index) => (
                  <Stack key={key} gap="xs">
                    {index > 0 ? <Separator /> : null}
                    <BucketRow label={key} bucket={bucket} updatedAt={snapshot.updatedAt} />
                  </Stack>
                ))}
              </Stack>
            </Card>
          ) : null}
        </Stack>
      ) : (
        <EmptyState
          icon="gauge"
          title="Sin lectura de cuota"
          description="Usa agy en tu terminal para capturar la cuota pasivamente, o pulsa Refrescar para tomar una lectura manual ahora."
        />
      )}

      {state ? <PassiveCaptureCard status={state.passiveCapture} /> : null}
      {state ? <WatchBridgeCard status={state.watchBridge} /> : null}
    </Stack>
  )
}
