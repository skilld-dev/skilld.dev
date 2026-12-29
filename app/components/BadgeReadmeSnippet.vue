<script setup lang="ts">
import type { SkillBadgeEmbedInput } from '~~/shared/skill-badge'
import { escapeHtml } from '~~/shared/highlight'
import { skillBadgeEmbed } from '~~/shared/skill-badge'

const {
  owner,
  repo,
  name,
  registryPath,
  showLabel = true,
  showLikes = false,
} = defineProps<Pick<SkillBadgeEmbedInput, 'owner' | 'repo' | 'name' | 'registryPath' | 'showLabel' | 'showLikes'>>()

const snippet = computed(() => skillBadgeEmbed({ owner, repo, name, registryPath, showLabel, showLikes }))
const escapedSnippet = computed(() => escapeHtml(snippet.value))
const { copy, copied } = useClipboard()

// The highlighter loads on demand. During SSR it runs on the server and the
// markup rides the payload, so the hub page ships no highlighter for one snippet.
const { data: snippetHtml } = await useAsyncData(
  () => `badge-snippet-html:${snippet.value}`,
  async () => {
    const { highlightCodeBody } = await import('#shared/highlight')
    return highlightCodeBody(snippet.value, 'html')
  },
  { watch: [snippet] },
)

function copySnippet(): void {
  void copy(snippet.value)
}
</script>

<template>
  <section aria-labelledby="readme-snippet-heading" data-testid="badge-readme-snippet">
    <h2 id="readme-snippet-heading" class="section-label">
      Add to your README
    </h2>
    <p class="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
      The badge links to <span class="break-all">skilld.dev{{ registryPath }}</span>.
      It matches the reader's light or dark GitHub theme.
    </p>
    <div class="mt-3 flex items-start gap-2">
      <code
        class="shiki min-w-0 flex-1 overflow-x-auto rounded-md border border-default bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre"
        v-html="snippetHtml ?? escapedSnippet"
      />
      <UButton
        type="button"
        :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
        color="neutral"
        variant="outline"
        class="min-h-11 min-w-11 shrink-0 justify-center"
        :aria-label="copied ? 'README snippet copied' : 'Copy README snippet'"
        @click="copySnippet"
      />
    </div>
  </section>
</template>
