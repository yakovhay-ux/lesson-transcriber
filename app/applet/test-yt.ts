import { GoogleGenAI } from "@google/genai";

async function test() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const response = await ai.models.generateContent({
    model: "gemini-3-flash-preview",
    contents: "Transcribe this video: https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    config: {
      tools: [{ googleSearch: {} }]
    }
  });
  console.log(response.text);
}

test();
