# Model trial: guide for the lead

Only you (the lead) have these tools. Never switch a model on your own.

When the owner asks to try a model against an agent's model:

1. Call `model_trial__plan {agent, candidate}`. It answers with the checks and the exact `run_job` command. If it refuses, say why in plain words and stop.
2. Start that command with `run_job`. It runs in the background; only one local-model trial runs at a time.
3. When the job ends, call `model_trial__scorecard {file}` and put the returned html block in the reply, with the verdict line.
4. If the owner then says to switch, call `model_trial__offer {agent, model, file}` and then `model_offer {action:'switch', agent, reason}`.

`model_trial__list {}` shows the last trials.

Real requests (optional): `model_trial__plan {agent, candidate, samples: true}` replays up to 5 of the owner's own recent typed requests to that agent on every model, with tools switched off. Use it only when the owner asks for it. The plan refuses it when the agent keeps its data on this computer (a keep-on-box agent, or a medical or legal team agent) or already uses a local model, unless every model in the trial is local; say that in plain words and stop. The answers are not graded and do not change the verdict: the owner reads them side by side on the scorecard ("Real requests (you judge)") and decides.
