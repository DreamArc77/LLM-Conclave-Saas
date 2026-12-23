import fs from 'fs';
import path from 'path';
import { truncationNote } from '@/lib/providers/truncation';
import { streamFromOpenAI } from '@/lib/providers/openai-adapter';
import { streamFromAnthropic } from '@/lib/providers/anthropic-adapter';
import { streamFromGemini } from '@/lib/providers/gemini-adapter';
import { selectUtilityModel } from '@/lib/context/utility-model';
import { trimContextForBudget } from '@/lib/context/tokens';
import {
  getUserRoleLabel,
  getParticipantSeparator,
  getDateLocaleString,
  getReportTemplate,
  getResearchMethod,
  getTokensLabel,
  getCreditCostLabel,
  getSummaryPromptFull,
} from '@/i18n/prompts';
import type { Locale } from '@/i18n';

const REPORT_MAX_INPUT_TOKENS = 48000;

export interface ConvMessage {
  role: 'user' | 'assistant';
  content: string;
  displayName?: string;
}

/**
 * Regenerate a report in a given locale from raw conversation messages.
 * Uses the same model-selection and prompt logic as generateSummary in relay/route.ts.
 */
export async function generateReportMarkdown(
  fullContext: ConvMessage[],
  query: string,
  locale: Locale,
): Promise<string> {
  const utilityModel = selectUtilityModel('report');
  if (!utilityModel) throw new Error('No model available for report generation');

  // Load locale-specific template
  let templateContent: string;
  const inlineTemplate = getReportTemplate(locale);
  if (inlineTemplate) {
    templateContent = inlineTemplate;
  } else {
    const templatePath = path.join(process.cwd(), 'src', 'AI智囊团专题研讨交付MD.md');
    templateContent = fs.readFileSync(templatePath, 'utf-8');
  }

  const userLabel = getUserRoleLabel(locale);
  const separator = getParticipantSeparator(locale);
  const dateLocale = getDateLocaleString(locale);

  const bounded = trimContextForBudget(fullContext, REPORT_MAX_INPUT_TOKENS, { locale });
  const conversation = bounded.messages
    .map((m) => `${m.role === 'user' ? userLabel : (m.displayName || 'AI')}:\n${m.content}`)
    .join('\n\n');

  const participatingModels = [
    ...new Set(fullContext.filter((m) => m.role === 'assistant').map((m) => m.displayName || 'AI')),
  ].join(separator);

  const totalChars = fullContext.reduce((sum, m) => sum + m.content.length, 0);
  const estimatedTokens = Math.round(totalChars / 2);

  const dateStr = new Date().toLocaleString(dateLocale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

  const researchMethod = getResearchMethod(locale, participatingModels, 0);
  const topicShort = query.slice(0, 30) + (query.length > 30 ? '...' : '');

  const filledTemplate = templateContent
    .replace('{{会议简要主题}}', topicShort)
    .replace('{{会议主题}}', query)
    .replace('{{获取当前时间}}', dateStr)
    .replace('{{估算全场对话的总Token消耗}}', getTokensLabel(locale, estimatedTokens))
    .replace('{{本次credit消耗}}', getCreditCostLabel(locale, 0))
    .replace(/\{\{请根据全场对话记录进行提炼。[\s\S]*?\}\}/, researchMethod);

  const summaryPrompt = getSummaryPromptFull(locale, filledTemplate, conversation);

  // Accumulate streamed chunks into a string. Reports are long-form, so start with
  // a generous cap and retry once with a larger one if the provider truncates.
  let markdown = '';
  let truncated = false;
  const writeSSE = async (data: { type: string; content?: string }) => {
    if (data.type === 'chunk' && data.content) markdown += data.content;
  };

  const runOnce = async (maxTokens: number) => {
    markdown = '';
    truncated = false;
    const onFinish = (result: { truncated: boolean }) => {
      truncated = result.truncated;
    };
    switch (utilityModel.protocol) {
      case 'openai-compatible':
        await streamFromOpenAI({
          apiKey: utilityModel.apiKey, baseUrl: utilityModel.baseUrl, model: utilityModel.modelId,
          messages: [{ role: 'user', content: summaryPrompt }], writeSSE, maxTokens, reasoningEnabled: false, onFinish,
        });
        break;
      case 'anthropic':
        await streamFromAnthropic({
          apiKey: utilityModel.apiKey, baseUrl: utilityModel.baseUrl, model: utilityModel.modelId,
          messages: [{ role: 'user', content: summaryPrompt }], writeSSE, maxTokens, reasoningEnabled: false, onFinish,
        });
        break;
      case 'google-gemini':
        await streamFromGemini({
          apiKey: utilityModel.apiKey, baseUrl: utilityModel.baseUrl, model: utilityModel.modelId,
          messages: [{ role: 'user', content: summaryPrompt }], writeSSE, maxTokens, reasoningEnabled: false, onFinish,
        });
        break;
      default:
        throw new Error('Unknown provider protocol');
    }
  };

  await runOnce(24000);
  if (truncated) {
    console.warn('[report] Truncated at 24000 tokens; retrying with 32000');
    await runOnce(32000);
  }
  if (truncated) {
    markdown += truncationNote(locale);
  }

  return markdown.trim();
}
