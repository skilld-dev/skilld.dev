<script setup lang="ts">
import type { HeldRepository, RepositoryAdmission } from '#layers/registry/server/utils/repository-admission'

definePageMeta({ layout: 'admin' })

useSeoMeta({
  title: 'Held repositories (admin)',
  robots: 'noindex,nofollow',
})

const toast = useToast()
// Never pre-filled: the reason is the record that a person judged this.
const reasons = reactive<Record<string, string>>({})
const submitting = ref<string | null>(null)

const { data, status, error, refresh } = await useFetch<{ total: number, repositories: HeldRepository[] }>(
  '/api/admin/held-repositories',
  {
    lazy: true,
    server: false,
  },
)

const repositories = computed(() => data.value?.repositories ?? [])

function repositoryKey(repository: { owner: string, repo: string }): string {
  return `${repository.owner}/${repository.repo}`
}

function leanLabel(repository: HeldRepository): string {
  return repository.lean
    ? `Model read: ${repository.lean.purpose}, ${Math.round(repository.lean.probability * 100)}%`
    : 'No description or README'
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat('en-AU', { dateStyle: 'medium' }).format(timestamp * 1000)
}

async function decide(repository: HeldRepository, decision: RepositoryAdmission['decision']) {
  const key = repositoryKey(repository)
  const reason = (reasons[key] ?? '').trim()
  if (reason.length < 10) {
    toast.add({
      title: 'Reason too short',
      description: 'Say why in at least 10 characters.',
      color: 'error',
    })
    return
  }

  submitting.value = key
  const response = await $fetch('/api/admin/held-repositories', {
    method: 'POST',
    body: { owner: repository.owner, repo: repository.repo, decision, reason },
  })
    .then(() => ({ _tag: 'ok' as const }))
    .catch(cause => ({ _tag: 'error' as const, cause }))

  submitting.value = null
  if (response._tag === 'error') {
    toast.add({
      title: 'Decision failed',
      description: response.cause instanceof Error ? response.cause.message : 'Try again.',
      color: 'error',
    })
    return
  }

  toast.add({
    title: decision === 'admitted' ? 'Repository admitted' : 'Repository rejected',
    description: decision === 'admitted' ? `${key} will be indexed in a few minutes.` : `${key} will not be indexed.`,
    color: 'success',
  })
  await refresh()
}
</script>

<template>
  <div class="space-y-6">
    <header class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <h1 class="text-2xl font-semibold">
          Held repositories
        </h1>
        <p class="mt-1 max-w-2xl text-sm leading-relaxed text-muted">
          The model could not confirm that these repositories publish software or original Skills.
          Admitting one indexes its Skills and grants no trust tier.
        </p>
      </div>
      <UButton
        label="Refresh"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="outline"
        :loading="status === 'pending'"
        class="min-h-11"
        @click="refresh()"
      />
    </header>

    <div
      v-if="error"
      class="rounded-lg border border-error/30 bg-error/10 p-5"
      role="alert"
    >
      <p class="font-medium text-error">
        Could not load held repositories.
      </p>
      <p class="mt-1 text-sm text-muted">
        {{ error.message || 'The admin API refused the request.' }}
      </p>
      <UButton
        label="Retry"
        color="neutral"
        variant="outline"
        class="mt-4 min-h-11"
        @click="refresh()"
      />
    </div>

    <div
      v-else-if="status === 'pending' && !data"
      class="space-y-3"
      role="status"
      aria-label="Loading held repositories"
    >
      <USkeleton v-for="index in 3" :key="index" class="h-40 rounded-lg" />
    </div>

    <section v-else aria-labelledby="held-repositories-heading">
      <div class="flex items-end justify-between gap-4">
        <h2 id="held-repositories-heading" class="text-xl font-semibold">
          Waiting on a person
        </h2>
        <span class="font-mono text-xs tabular-nums text-muted">{{ repositories.length }} of {{ data?.total ?? 0 }}</span>
      </div>

      <div
        v-if="repositories.length === 0"
        class="mt-4 rounded-lg border border-default bg-elevated p-6"
        role="status"
      >
        <p class="font-medium">
          No held repositories
        </p>
      </div>

      <ul v-else class="mt-4 space-y-4">
        <li
          v-for="repository in repositories"
          :key="repositoryKey(repository)"
          class="rounded-lg border border-default bg-default p-4 sm:p-5"
        >
          <a
            :href="`https://github.com/${repositoryKey(repository)}`"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex min-h-11 items-center break-all font-mono font-medium hover:text-primary"
          >
            {{ repositoryKey(repository) }}
            <UIcon name="i-lucide-external-link" class="ms-2 size-4 shrink-0" aria-hidden="true" />
          </a>
          <div class="flex flex-wrap items-center gap-2">
            <UBadge
              :label="repository.requested ? 'Requested' : 'Discovered'"
              :color="repository.requested ? 'warning' : 'neutral'"
              variant="subtle"
              size="xs"
            />
            <span class="font-mono text-xs text-muted">
              {{ leanLabel(repository) }}
              · {{ repository.skillCount ?? 'unknown' }} {{ repository.skillCount === 1 ? 'Skill' : 'Skills' }}
              · {{ formatDate(repository.evaluatedAt) }}
            </span>
          </div>
          <p v-if="repository.description" class="mt-3 text-sm leading-relaxed text-muted">
            {{ repository.description }}
          </p>

          <UFormField
            :label="`Reason for ${repositoryKey(repository)}`"
            :name="`reason-${repositoryKey(repository)}`"
            :ui="{ label: 'sr-only' }"
            class="mt-4"
          >
            <UTextarea
              v-model="reasons[repositoryKey(repository)]"
              :rows="2"
              autoresize
              placeholder="Why this decision, in your words"
              class="w-full"
            />
          </UFormField>
          <div class="mt-3 flex flex-wrap gap-2">
            <UButton
              label="Admit"
              icon="i-lucide-check"
              :loading="submitting === repositoryKey(repository)"
              class="min-h-11"
              @click="() => decide(repository, 'admitted')"
            />
            <UButton
              label="Reject"
              icon="i-lucide-x"
              color="error"
              variant="outline"
              :disabled="submitting === repositoryKey(repository)"
              class="min-h-11"
              @click="() => decide(repository, 'rejected')"
            />
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>
