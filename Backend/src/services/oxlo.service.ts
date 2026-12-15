import axios from "axios";
import dotenv from "dotenv";
import prisma from "../lib/prisma.js";
import { KnowledgeService } from "./knowledge.service.js";

dotenv.config();

const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";
const REQUEST_TIMEOUT_MS = 15000;

export interface AnalysisResponse {
  category: string;
  urgency: "Low" | "Medium" | "High";
  sentiment: string;
  summary: string;
  suggestedReply: string;
  recommendedAction: string;
  confidence: number;
}

export class OxloService {
  static async analyzeMessage(userId: string, userMessage: string, retries = 3): Promise<AnalysisResponse> {
    const legacyOxloKey = process.env.OXLO_API_KEY;
    const apiKey =
      process.env.GROQ_API_KEY ||
      process.env.LLM_API_KEY ||
      (legacyOxloKey?.startsWith("gsk_") ? legacyOxloKey : undefined);
    const baseUrl = process.env.GROQ_BASE_URL || process.env.LLM_BASE_URL || DEFAULT_GROQ_BASE_URL;
    const model = process.env.GROQ_MODEL || process.env.LLM_MODEL || DEFAULT_GROQ_MODEL;

    if (!apiKey) {
      throw new Error("GROQ_API_KEY is not defined in environment variables");
    }

    // 1. Fetch Structured Business Profile
    const profile = await prisma.businessProfile.findUnique({
      where: { userId }
    });

    // 2. Fetch Unstructured Deep Knowledge (RAG)
    const deepKnowledge = await KnowledgeService.getRelevantContext(userId, userMessage);

    const businessContext = profile ? `
Business Information:
- Company Name: ${profile.companyName}
- Description: ${profile.companyDescription || "N/A"}
- Tone: ${profile.supportTone}
- Refund Policy: ${profile.refundPolicy || "N/A"}
- Delivery Policy: ${profile.deliveryPolicy || "N/A"}
- Business Hours: ${profile.businessHours || "N/A"}
- Escalation: ${profile.escalationInstructions || "N/A"}

Retrieved Knowledge Base Context:
${deepKnowledge || "No specific FAQ context found for this message."}

Brand Reply Examples:
${profile.brandVoiceExamples || "N/A"}

Avoid These Phrases:
${profile.restrictedPhrases || "N/A"}
` : "User hasn't configured a business profile yet. Use a professional, friendly, and neutral tone.";

    const prompt = `
You are a highly capable customer support AI assistant.
${businessContext}

Analyze the following customer message and return ONLY valid JSON in this exact format:

{
  "category": "String",
  "urgency": "Low | Medium | High",
  "sentiment": "String",
  "summary": "String",
  "suggestedReply": "String",
  "recommendedAction": "String",
  "confidence": Number (0-100)
}

Customer message:
"""
${userMessage}
"""
    `;

    for (let i = 0; i < retries; i++) {
      try {
        const response = await axios.post(
          baseUrl,
          {
            model,
            messages: [
              {
                role: "system",
                content: "You are a customer support AI assistant. Always respond with valid JSON only.",
              },
              { role: "user", content: prompt },
            ],
            response_format: { type: "json_object" },
          },
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            timeout: REQUEST_TIMEOUT_MS,
          }
        );

        const rawContent: string = response.data.choices[0].message.content;
        const cleanedContent = rawContent
          .replace(/^```json\s*/i, "")
          .replace(/^```\s*/i, "")
          .replace(/```$/i, "")
          .trim();

        return JSON.parse(cleanedContent) as AnalysisResponse;
      } catch (error: any) {
        const status = error.response?.status;
        const apiErrorMessage = error.response?.data?.error?.message || error.response?.data?.detail;
        const isTransientError =
          status === 429 ||
          status === 502 ||
          status === 503 ||
          apiErrorMessage?.toLowerCase().includes("high traffic") ||
          apiErrorMessage?.toLowerCase().includes("rate limit");

        if (isTransientError && i < retries - 1) {
          const waitTime = Math.pow(2, i) * 1000;
          console.log(`AI provider busy. Retrying in ${waitTime}ms... (Attempt ${i + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, waitTime));
          continue;
        }

        console.error("AI Provider Error:", error.response?.data || error.message);

        if (status === 401 || status === 403) {
          throw new Error("Invalid Groq API key or unauthorized request. Please check GROQ_API_KEY.");
        }
        if (error.code === "ECONNABORTED") {
          throw new Error("AI analysis timed out while contacting Groq. Please try again.");
        }
        if (status === 429 || status === 503) {
          throw new Error("Groq AI is temporarily busy or rate-limited. Please try again shortly.");
        }

        throw new Error(apiErrorMessage || "Failed to analyze message with Groq AI. Please try again.");
      }
    }

    throw new Error("Groq AI is temporarily unavailable. Please try again shortly.");
  }
}
