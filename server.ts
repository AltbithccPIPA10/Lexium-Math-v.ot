import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = 3000;

// Increase limit to handle base64 audio payloads nicely
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Shared Gemini client initializer (lazy loaded)
let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key === "MY_GEMINI_API_KEY" || key === "") {
    throw new Error("GEMINI_API_KEY is not configured. Please add your key in Settings > Secrets.");
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

// Check configuration state
app.get("/api/config-status", (req, res) => {
  const hasKey = !!process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== "MY_GEMINI_API_KEY" && process.env.GEMINI_API_KEY !== "";
  res.json({
    geminiApiKeyConfigured: hasKey,
    appUrl: process.env.APP_URL || "http://localhost:3000"
  });
});

// Endpoint to evaluate math audio using Gemini API
app.post("/api/evaluate-math-audio", async (req, res) => {
  try {
    const { operation, correctAnswer, audioBase64, mimeType, durationSeconds, clientTranscript } = req.body;

    if (!operation || !audioBase64) {
      return res.status(400).json({
        error: "Missing required parameters: operation and audioBase64 are required."
      });
    }

    // Helper function to turn Portuguese words ("dezesseis", "oitenta e cinco") to numbers
    const parsePortugueseNumber = (text: string): number | null => {
      if (!text) return null;
      const normalized = text.toLowerCase().trim().replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, "");
      
      const wordMap: { [key: string]: number } = {
        zero: 0, um: 1, dois: 2, tres: 3, três: 3, quatro: 4, cinco: 5,
        seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12,
        treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16,
        dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30,
        quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80,
        noventa: 90, cem: 100, cento: 100
      };

      // Direct digit parsing
      const parsed = parseFloat(normalized);
      if (!isNaN(parsed)) return parsed;

      // Compound words parsing ("oitenta e cinco" -> 85, "vinte e um" -> 21)
      const parts = normalized.split(/\s+e\s+|\s+/);
      let total = 0;
      let matches = false;
      
      for (const part of parts) {
        if (wordMap[part] !== undefined) {
          total += wordMap[part];
          matches = true;
        }
      }
      
      if (matches) return total;
      return null;
    };

    // Fallback handler function so we can reuse it
    const respondWithBrowserFallback = (warningMsg: string, details?: string) => {
      console.warn(`Fallback triggered: ${warningMsg}. Details: ${details || ""}`);
      const transcritoSound = clientTranscript ? String(clientTranscript).trim() : "null";
      const cleanTranscriptVal = transcritoSound.toLowerCase();
      const cleanCorrectVal = String(correctAnswer).trim().toLowerCase();

      let isCorrect = false;
      if (cleanTranscriptVal !== "null" && cleanTranscriptVal !== "") {
        const audioNum = parsePortugueseNumber(cleanTranscriptVal);
        const correctNum = parsePortugueseNumber(cleanCorrectVal);

        if (audioNum !== null && correctNum !== null) {
          isCorrect = Math.round(audioNum) === Math.round(correctNum);
        } else {
          isCorrect = cleanTranscriptVal === cleanCorrectVal;
        }
      }

      const finalResultado = isCorrect ? "ACERTO" : "ERRO";

      return res.json({
        simulated: true,
        warning: warningMsg,
        item_estimulo: operation,
        gabarito_correto: String(correctAnswer),
        transcrit_do_audio: transcritoSound,
        transcrito_do_audio: transcritoSound,
        resultado: finalResultado,
        tempo_resposta_segundos: durationSeconds || 1.45,
        operacao: operation,
        resposta_aluno: transcritoSound,
        transcription: `[Web Speech Capturado] Aluno respondeu: "${transcritoSound}" (${finalResultado === "ACERTO" ? "Acertou!" : "Errou"})`
      });
    };

    let ai;
    try {
      ai = getGeminiClient();
    } catch (err: any) {
      return respondWithBrowserFallback(
        "Usando inteligência auditiva em tempo real com transcrição do navegador (Sem chave de Secrets da API Gemini).",
        err.message
      );
    }

    const systemInstruction = `Você é o motor de transcrição fonética puramente numérica do LExium Math. Sua única e absoluta função é ouvir o áudio gravado e extrair o número falado pelo usuário.

Regras de Operação Estritas:
1. Você NÃO tem acesso à operação matemática da tela e NÃO sabe o gabarito. Não tente adivinhar ou corrigir o usuário.
2. Identifique o último número falado de forma clara. 
   - Se o usuário disser "cinco", retorne estritamente: 5
   - Se o usuário disser "dezesseis", retorne estritamente: 16
   - Se o usuário disser "vinte e um", retorne estritamente: 21
3. Se houver apenas ruído de fundo, silêncio ou se nenhuma palavra numérica for identificada, retorne estritamente: null
4. Sua saída deve conter APENAS o número puro ou null. Não inclua pontos finais, saudações ou explicações.`;

    const promptText = `Ouça o áudio do aluno de forma independente de qualquer cálculo e extraia apenas o número dito em algarismos numéricos.
Responda em formato JSON contendo o campo "transcrito_do_audio". Se não houver fala ou for apenas ruído, "transcrito_do_audio" deve ser "null".`;

    const audioPart = {
      inlineData: {
        mimeType: mimeType || "audio/webm",
        data: audioBase64
      }
    };

    console.log(`Sending evaluation request to Gemini API. Model: gemini-3.5-flash`);

    try {
      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash",
        contents: {
          parts: [
            audioPart,
            { text: promptText }
          ]
        },
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              transcrito_do_audio: { type: Type.STRING, description: "Número pronunciado em algarismos (ex: '20', '16') ou a palavra 'null' se incompreensível/silêncio/ruído." }
            },
            required: ["transcrito_do_audio"]
          }
        }
      });

      const outputText = response.text || "{}";
      console.log("Gemini API raw response text:", outputText);

      let parsedResult;
      try {
        parsedResult = JSON.parse(outputText);
      } catch (parseError) {
        console.error("Failed to parse Gemini JSON output structure:", outputText);
        // Fallback parse attempts
        const match = outputText.match(/\{[\s\S]*\}/);
        if (match) {
          parsedResult = JSON.parse(match[0]);
        } else {
          throw new Error("Invalid output format from Gemini");
        }
      }

      const transcritoSound = parsedResult.transcrito_do_audio ? parsedResult.transcrito_do_audio.trim() : "null";

      // Lógica determinística e blindada contra alucinações (rodando no back-end)
      const cleanTranscription = transcritoSound.toLowerCase();
      const cleanCorrectAnswer = String(correctAnswer).trim().toLowerCase();

      let isCorrect = false;
      if (cleanTranscription !== "null" && cleanTranscription !== "") {
        const parsedAudioNum = parsePortugueseNumber(cleanTranscription);
        const parsedCorrectNum = parsePortugueseNumber(cleanCorrectAnswer);
        
        if (parsedAudioNum !== null && parsedCorrectNum !== null) {
          isCorrect = Math.round(parsedAudioNum) === Math.round(parsedCorrectNum);
        } else {
          isCorrect = cleanTranscription === cleanCorrectAnswer;
        }
      }

      const finalResultado = isCorrect ? "ACERTO" : "ERRO";

      return res.json({
        simulated: false,
        item_estimulo: operation,
        gabarito_correto: String(correctAnswer),
        transcrit_do_audio: transcritoSound,
        transcrito_do_audio: transcritoSound,
        resultado: finalResultado,
        tempo_resposta_segundos: Number(durationSeconds) || 1.45,
        // Compatibilidade legada para o frontend antigo
        operacao: operation,
        resposta_aluno: transcritoSound,
        transcription: `Transcrito de áudio: "${transcritoSound}" (${finalResultado})`
      });
    } catch (geminiError: any) {
      console.error("Gemini API error. Falling back to browser transcription:", geminiError);
      return respondWithBrowserFallback(
        "Processado via transcrição do navegador (com fallback de segurança devido à instabilidade temporária na API Gemini).",
        geminiError.message
      );
    }

  } catch (error: any) {
    console.error("Error evaluating student math audio:", error);
    res.status(500).json({
      error: "Ocorreu um erro ao avaliar o áudio do aluno.",
      details: error.message
    });
  }
});

// Endpoint dedicated for the Vercel-optimized /api/analyze-math standard
app.post("/api/analyze-math", async (req, res) => {
  try {
    const { audio, mimeType } = req.body;

    if (!audio) {
      return res.status(400).json({ error: "Nenhum payload de áudio foi recebido no servidor Math." });
    }

    let ai;
    try {
      ai = getGeminiClient();
    } catch (err: any) {
      console.warn("Chave de API do Gemini ausente localmente:", err.message);
      return res.status(500).json({
        error: "Chave de API do Gemini não está configurada localmente.",
        details: err.message
      });
    }

    // Multi-model fallback logic to guarantee high-availability
    let response = null;
    let fallbackSuccess = false;
    let lastError = null;
    
    const modelCandidates = [
      "gemini-3.5-flash",
      "gemini-2.5-flash",
      "gemini-2.0-flash",
      "gemini-3.1-flash-lite"
    ];

    for (const modelName of modelCandidates) {
      try {
        console.log(`[Local Server] tentando chamar o modelo: ${modelName}`);
        const apiResponse = await ai.models.generateContent({
          model: modelName,
          contents: [
            {
              inlineData: {
                data: audio,
                mimeType: mimeType || "audio/mp3",
              },
            },
            {
              text: "Você é um transcritor numérico de áudio infantil totalmente cego. Sua única tarefa é ouvir o áudio e escrever APENAS o número que a criança pronunciou em algarismos (ex: se ouviu 'cinco', escreva '5'). Não faça cálculos, não tente adivinhar a conta da tela e não corrija o aluno. Se houver apenas silêncio ou ruído, retorne estritamente a palavra: null"
            }
          ],
          config: {
            temperature: 0.0,
          },
        });
        
        if (apiResponse) {
          response = apiResponse;
          fallbackSuccess = true;
          console.log(`[Local Server] Sucesso com o modelo: ${modelName}`);
          break;
        }
      } catch (err: any) {
        console.warn(`[Local Server] Falha com o modelo ${modelName}:`, err.message);
        lastError = err;
      }
    }

    if (!fallbackSuccess || !response) {
      throw lastError || new Error("Nenhum modelo do Gemini respondeu à solicitação.");
    }

    const resultadoTexto = response.text ? response.text.trim() : "null";

    return res.status(200).json({
      transcricao: resultadoTexto,
      transcrito_do_audio: resultadoTexto,
      transcrit_do_audio: resultadoTexto,
      resposta_aluno: resultadoTexto,
      simulated: false
    });

  } catch (error: any) {
    console.error("[CRASH SERVER LOCAL] Erro na rota do LExium Math:", error);
    return res.status(500).json({
      error: "Falha interna no motor de transcrição matemática local.",
      details: error.message,
    });
  }
});

// Configure Vite or file serving
const startServer = async () => {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    // Serve index.html for any SPA routes
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[LExium Server] Rodando no endereço http://localhost:${PORT}`);
  });
};

if (process.env.VERCEL !== "1") {
  startServer().catch((err) => {
    console.error("Houve uma falha ao iniciar o servidor express:", err);
  });
}

export default app;
