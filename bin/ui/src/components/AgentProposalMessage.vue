<script setup lang="ts">
import { computed, ref } from "vue";
import AgentProposalPreview from "@/components/AgentProposalPreview.vue";
import AgentStrategyFlowPreview from "@/components/AgentStrategyFlowPreview.vue";
import type { AgentProposal } from "@/services/agent";

const props = defineProps<{
  proposal: AgentProposal;
  targetFile: "indicators" | "strategy";
  source: string;
  pending?: boolean;
  cancelDisabled?: boolean;
  applyDisabled?: boolean;
  undoAvailable?: boolean;
  redoAvailable?: boolean;
  undoLoading?: boolean;
  redoLoading?: boolean;
  undoDisabled?: boolean;
  redoDisabled?: boolean;
  recreateAvailable?: boolean;
  recreateDisabled?: boolean;
}>();

const previewAvailable = ref(false);
const canReview = computed(
  () =>
    Boolean(props.source) &&
    (props.targetFile === "strategy" || previewAvailable.value),
);

const emit = defineEmits<{
  "view-in-code": [];
  "cancel-proposal": [];
  "apply-proposal": [];
  "undo-proposal": [];
  "redo-proposal": [];
  "recreate-proposal": [];
}>();
</script>

<template>
  <div class="agent-proposal-message">
    <div class="proposal-message-heading">
      <div class="proposal-message-copy">
        <p class="proposal-message-title">
          {{ targetFile === "strategy" ? "Propuesta de estrategia" : "Propuesta de indicadores" }}
        </p>
        <p class="proposal-message-summary">{{ proposal.summary }}</p>
      </div>
    </div>
    <AgentProposalPreview
      v-if="targetFile === 'indicators'"
      :source="source"
      :expected-revision="proposal.base_revision"
      @availability-change="previewAvailable = $event"
    />
    <template v-else>
      <AgentStrategyFlowPreview
        :source="source"
      />
      <UAlert
        color="info"
        variant="subtle"
        icon="i-lucide-shield-check"
        title="Comprobación estática completada"
        description="El diagrama describe la estructura del código; la comprobación de comportamiento requiere ejecutar un backtest después de aplicarla."
        class="strategy-validation-alert"
      />
    </template>
    <div class="proposal-message-actions">
      <UButton
        type="button"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-code-xml"
        :disabled="!source"
        @click="emit('view-in-code')"
      >
        Code
      </UButton>
      <div v-if="pending" class="proposal-decision-actions">
        <UButton
          type="button"
          size="xs"
          color="neutral"
          variant="ghost"
          :disabled="cancelDisabled || !canReview"
          @click="emit('cancel-proposal')"
        >
          Cancel
        </UButton>
        <UButton
          type="button"
          size="xs"
          color="primary"
          :disabled="applyDisabled || !canReview"
          @click="emit('apply-proposal')"
        >
          Apply
        </UButton>
      </div>
      <UButton
        v-else-if="undoAvailable"
        type="button"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-rotate-ccw"
        :loading="undoLoading"
        :disabled="undoDisabled"
        @click="emit('undo-proposal')"
      >
        Undo
      </UButton>
      <UButton
        v-else-if="redoAvailable"
        type="button"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-rotate-cw"
        :loading="redoLoading"
        :disabled="redoDisabled"
        @click="emit('redo-proposal')"
      >
        Rehacer
      </UButton>
      <UButton
        v-else-if="recreateAvailable"
        type="button"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-refresh-cw"
        :disabled="recreateDisabled"
        @click="emit('recreate-proposal')"
      >
        Recrear propuesta
      </UButton>
    </div>
  </div>
</template>

<style scoped>
.agent-proposal-message {
  width: min(100%, 760px);
  min-width: 0;
  margin-top: var(--space-4);
}

.proposal-message-heading {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}

.proposal-message-copy {
  min-width: 0;
}

.proposal-message-title {
  margin: 0;
  color: var(--color-foreground);
  font-size: var(--text-small);
  font-weight: 600;
}

.proposal-message-summary {
  margin: var(--space-1) 0 0;
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.proposal-message-actions {
  display: flex;
  width: min(100%, 760px);
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  margin: calc(-1 * var(--space-2)) auto 0;
}

.strategy-validation-alert {
  width: min(100%, 760px);
  margin: 0 auto var(--space-4);
}

.proposal-decision-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-3);
}
</style>
