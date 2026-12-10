import path from "node:path";
import { loadAllRecipes } from "../engine/recipe-loader";
import { planReelFromRecipe } from "../engine/smart-planner";
import {
  ALL_FIXTURE_SETS,
  buildSyntheticFixtureSet,
  verifyBlueprintQa,
} from "../engine/qa-harness";

async function main() {
  const { recipes, errors } = await loadAllRecipes(
    path.resolve(process.cwd(), "recipes")
  );
  if (errors.length > 0) {
    console.error("Recipe load errors:", errors);
    process.exit(1);
  }

  let total = 0;
  let failures = 0;

  for (const recipe of recipes) {
    for (const fixtureName of ALL_FIXTURE_SETS) {
      total += 1;
      const assets = buildSyntheticFixtureSet(fixtureName);
      const blueprint = planReelFromRecipe({
        recipe,
        assets,
        brandName: "@nodoubtcafe",
        bpm: 120,
        spikesSec: [0.5, 1.4, 2.3, 3.2, 4.1, 5.2, 6.4, 7.8, 9.2, 10.6, 12.0],
      });

      const qa = verifyBlueprintQa({
        recipe,
        blueprint,
        uniqueSourceCount: assets.length,
        beatGridSec: [0.5, 1.4, 2.3, 3.2, 4.1, 5.2, 6.4, 7.8, 9.2, 10.6, 12.0],
      });

      if (!qa.passed) {
        failures += 1;
        console.error(
          `[QA FAIL] ${recipe.id} × ${fixtureName}:`,
          qa.violations.join("; ")
        );
      }
    }
  }

  console.info(
    `[QA Matrix] Checked ${total} (recipe × fixture) combinations: ${total - failures} passed, ${failures} failed.`
  );
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
