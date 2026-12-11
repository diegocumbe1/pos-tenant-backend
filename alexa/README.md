# Modelo de interacción de Alexa

`interaction-model.json` es la **fuente única**, y es el modelo de la skill de
plataforma. Una prueba lo compara contra el `switch` de `alexa.service.ts`.

## Generar el modelo

```bash
# Skill de plataforma: tal cual, solo cambia el nombre de invocación si se pide.
npm run --silent alexa:model > lynko.json

# Skill de un negocio: sin slot de negocio ni intents de plataforma.
npm run --silent alexa:model -- --tenant --name "mi panel de belleza" > bella-chic.json
```

Pega la salida en la consola de Amazon, en **Build → Interaction Model → JSON
Editor**, y haz **Save** y **Build** en cada idioma de la skill.

## Agregar un intent

1. Agrégalo en `interaction-model.json`.
2. Agrégalo en el `switch` de `alexa.service.ts`, dentro de `guarded()` o
   `forBusiness()`. Si falta uno de los dos, la prueba falla.
3. Regenera el modelo de cada skill y publícalo.

Las skills de negocio no llevan `{negocio}`: la skill es el negocio.

## Pregunta libre (`ask_lynko`)

Comodín para lo que no encaja en ningún intent fijo: "quiero saber cómo me fue
esta semana comparado con la pasada", "pregúntale a linko qué cliente me debe
más". Claude elige la consulta y arma la frase; los intents fijos siguen sin LLM.

- Herramientas: `src/assistant/tools/assistant-tools.ts`, los mismos métodos de
  `AssistantService`. Solo lectura. Es el catálogo que publicará el servidor MCP.
- Motor: `src/assistant/llm/claude-ask.service.ts`. Tope de 6 s y 4 turnos;
  mientras tanto Alexa dice "Dame un segundo" (respuesta progresiva).
- El negocio lo resuelve el backend en cada herramienta, con las reglas de
  siempre (`skill.tenantId`, nombrado o el de la sesión). Claude no lo elige.
- Las cifras salen de las herramientas; los costos internos siguen ocultos para
  quien no es dueño porque `AssistantService` no los entrega.
- Apagado hasta `ASSISTANT_LLM_ENABLED=true`. El texto de la pregunta no se
  registra en logs ni en telemetría.

El slot es `AMAZON.SearchQuery`, que exige una frase de entrada: "pregunta…",
"quiero saber…", "pregúntale a linko…", "consulta…". No se usan "dime" ni
"busca" porque ya son de `sales_summary` y `product_lookup`.
