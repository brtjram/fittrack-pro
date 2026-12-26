import Anthropic from '@anthropic-ai/sdk';
import { AI_MODEL, normalizeUsage } from '@/lib/algorithms/ai-usage';
import { logAiUsage } from '@/lib/services/ai-usage-service';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

export interface AnalyzedFoodItem {
  name: string;
  servingDescription: string;
  servingSizeG: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  confidence: 'high' | 'medium' | 'low';
}

export interface PhotoAnalysisResult {
  items: AnalyzedFoodItem[];
  notes?: string;
}

const SUPPORTED_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
type SupportedMediaType = (typeof SUPPORTED_MEDIA_TYPES)[number];

function isSupportedMediaType(mediaType: string): mediaType is SupportedMediaType {
  return (SUPPORTED_MEDIA_TYPES as readonly string[]).includes(mediaType);
}

const logFoodItemsTool: Anthropic.Tool = {
  name: 'log_food_items',
  // Strict schema (additionalProperties: false on every object) is the
  // Sonnet 5.6 replacement for forced tool use: that model rejects
  // tool_choice {type:'tool'|'any'} with a 400, so calls use 'auto' and
  // rely on the system prompt + this schema + one retry (runFoodAnalysis).
  strict: true,
  // Tool schema is part of the cached prefix (see system blocks below).
  cache_control: { type: 'ephemeral' },
  description: 'Report every distinct food or drink item visible in the photo with an estimated portion and macros.',
  input_schema: {
    type: 'object' as const,
    properties: {
      items: {
        type: 'array',
        description: 'One entry per distinct food/drink item. Combine components of a clearly single dish (e.g. a sandwich) into one item rather than separating bread/filling; separate items eaten as distinct portions (e.g. rice and chicken on the same plate).',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short, specific food name (e.g. "Grilled chicken breast", not just "chicken").' },
            servingDescription: { type: 'string', description: 'Estimated portion in natural units, e.g. "1 cup (150g)" or "6 oz".' },
            servingSizeG: { type: 'number', description: 'Estimated weight of this portion in grams.' },
            calories: { type: 'number', description: 'Estimated total calories for this portion.' },
            protein: { type: 'number', description: 'Estimated grams of protein for this portion.' },
            carbs: { type: 'number', description: 'Estimated grams of carbohydrate for this portion.' },
            fat: { type: 'number', description: 'Estimated grams of fat for this portion.' },
            confidence: {
              type: 'string',
              enum: ['high', 'medium', 'low'],
              description: 'How confident the estimate is — lower for ambiguous portions, mixed/hidden ingredients (sauces, oil), or foods that are hard to identify.',
            },
          },
          required: ['name', 'servingDescription', 'servingSizeG', 'calories', 'protein', 'carbs', 'fat', 'confidence'],
          additionalProperties: false,
        },
      },
      notes: {
        type: 'string',
        description: 'Optional short caveat for the user, e.g. "Sauce/dressing amount is a rough guess" or "Couldn\'t fully see what\'s under the greens."',
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
};


/**
 * One estimation call. Sonnet 5.6 always thinks and rejects forced tool
 * use, so: tool_choice 'auto', max_tokens sized for thinking + the tool
 * call, and a single retry with an explicit reminder if the model answers
 * in text instead of calling log_food_items.
 */
async function runFoodAnalysis(
  userId: string,
  systemText: string,
  content: Anthropic.MessageParam['content'],
  failureMessage: string,
): Promise<PhotoAnalysisResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content }];
    if (attempt === 1) {
      messages.push({
        role: 'user',
        content: 'You must report the estimate by calling the log_food_items tool. Do not reply with text.',
      });
    }
    const response = await client.messages.create({
      model: AI_MODEL,
      max_tokens: 4096,
      system: [{ type: 'text', cache_control: { type: 'ephemeral' }, text: systemText }],
      messages,
      tools: [logFoodItemsTool],
      tool_choice: { type: 'auto' },
    });

    void logAiUsage({ userId, feature: 'food_ai', usage: normalizeUsage(response.usage) });

    const toolUse = response.content.find(
      (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use' && block.name === 'log_food_items',
    );
    if (toolUse) {
      const input = toolUse.input as PhotoAnalysisResult;
      return { items: input.items ?? [], notes: input.notes };
    }
  }
  throw new Error(failureMessage);
}

/**
 * Sends a food photo (and optional description) to Claude vision and returns
 * structured per-item macro estimates via the log_food_items tool, so the
 * response is parseable rather than free text.
 */
export async function analyzeFoodPhoto(
  userId: string,
  base64Image: string,
  mediaType: string,
  description?: string,
): Promise<PhotoAnalysisResult> {
  if (!isSupportedMediaType(mediaType)) {
    throw new Error(`Unsupported image type "${mediaType}". Use JPEG, PNG, WebP, or GIF.`);
  }

  const promptText = description
    ? `Identify the food/drink items in this photo and estimate their macros. Additional context from the user: "${description}"`
    : 'Identify the food/drink items in this photo and estimate their macros.';

  return runFoodAnalysis(
    userId,
    'You are a nutrition estimation assistant. Look carefully at portion sizes relative to plates/utensils/hands for scale, account for visible oil/sauce/dressing, and prefer realistic home/restaurant portions over exact lab measurements — these are estimates, not lab analysis. Always call log_food_items with your best estimate rather than refusing, even if visibility is imperfect; use low confidence and the notes field for genuine uncertainty. Never reply with text instead of calling the tool.',
    [
      {
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: base64Image },
      },
      { type: 'text', text: promptText },
    ],
    'Could not analyze this photo — no food items were identified.',
  );
}

/**
 * Same estimation path as analyzeFoodPhoto but from a plain-text description
 * only (no image) — for logging food by typing/dictating what was eaten.
 */
export async function analyzeFoodDescription(userId: string, description: string): Promise<PhotoAnalysisResult> {
  return runFoodAnalysis(
    userId,
    'You are a nutrition estimation assistant. The user will describe, in their own words, food or drink they ate — parse out each distinct item, infer realistic portions from any quantities/units they give (or a reasonable default serving if they give none), and account for stated cooking method/sauces/oil. Prefer realistic home/restaurant portions over exact lab measurements — these are estimates, not lab analysis. Always call log_food_items with your best estimate rather than refusing; use low confidence and the notes field for genuine ambiguity (e.g. no portion given, unclear ingredient). Never reply with text instead of calling the tool.',
    `Identify the food/drink items in this description and estimate their macros: "${description}"`,
    'Could not identify any food items in that description.',
  );
}
