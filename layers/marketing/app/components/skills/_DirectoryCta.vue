<script setup lang="ts">
const { state: auth } = useAuth()
const cards = computed(() => [
  ...(auth.value._tag !== 'signed-in'
    ? [{ id: 'signup', title: 'Watch for changes', description: 'Watch a repo. Get monthly Skill updates with commits affecting its Skills. If nothing changed, we send nothing.', label: 'Sign in with GitHub', to: '/login' }]
    : []),
  ...(auth.value._tag !== 'signed-in' || !auth.value.user.onboarded
    ? [{ id: 'weekly', title: 'Trending skills this week', description: 'Get the latest skills devs are talking about in your inbox.', label: 'Sign in with GitHub', to: '/login' }]
    : []),
  { id: 'mcp', title: 'Add the MCP server', description: 'Search from your agent instead.', label: 'Add the skilld MCP server', to: '/developers?setup=mcp' },
])
// Pick once per visit. The promotion stays still while someone reads or acts.
const selection = useState('skills-directory-promotion', () => Math.random())
const current = computed(() => cards.value[Math.floor(selection.value * cards.value.length)]!)
</script>

<template>
  <div class="rounded-lg border border-default bg-elevated p-5">
    <h2 class="text-base font-semibold leading-snug text-default">
      {{ current.title }}
    </h2>
    <p class="mt-2 text-sm leading-relaxed text-muted">
      {{ current.description }}
    </p>
    <UButton :to="current.to" :label="current.label" :ui="{ label: '!whitespace-normal text-center' }" trailing-icon="i-lucide-arrow-up-right" class="mt-5 min-h-11 w-full justify-center" size="sm" />
    <NuxtLink v-if="current.id === 'weekly'" to="/weekly/preview" external class="mt-2 flex min-h-11 items-center justify-center text-center font-mono text-xs text-muted underline underline-offset-2 hover:text-default">
      Preview the weekly
    </NuxtLink>
  </div>
</template>
