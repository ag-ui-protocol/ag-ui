package main

import (
	"encoding/json"
	"errors"
	"fmt"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool"
	"google.golang.org/adk/v2/tool/functiontool"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

type ingredient struct {
	Icon   string `json:"icon" jsonschema:"An emoji for the ingredient"`
	Name   string `json:"name"`
	Amount string `json:"amount"`
}

type recipe struct {
	Title              string       `json:"title"`
	SkillLevel         string       `json:"skill_level" jsonschema:"Beginner, Intermediate or Advanced"`
	SpecialPreferences []string     `json:"special_preferences,omitempty" jsonschema:"Any of: High Protein, Low Carb, Spicy, Budget-Friendly, One-Pot Meal, Vegetarian, Vegan"`
	CookingTime        string       `json:"cooking_time,omitempty" jsonschema:"5 min, 15 min, 30 min, 45 min or 60+ min"`
	Ingredients        []ingredient `json:"ingredients" jsonschema:"All ingredients, old and new"`
	Instructions       []string     `json:"instructions" jsonschema:"All instructions, old and new"`
	Changes            string       `json:"changes,omitempty" jsonschema:"What changed compared to the previous recipe"`
}

// generateRecipe writes the recipe to the session state. The adapter sends the
// change to the frontend, which shows and edits the same state.
func generateRecipe(ctx agent.Context, args recipe) (map[string]string, error) {
	if err := ctx.State().Set("recipe", args); err != nil {
		return nil, err
	}
	return map[string]string{"status": "success", "message": "Recipe generated successfully"}, nil
}

func recipeInstruction(ctx agent.ReadonlyContext) (string, error) {
	current, err := ctx.ReadonlyState().Get("recipe")
	if err != nil && !errors.Is(err, session.ErrStateKeyNotExist) {
		return "", err
	}
	state, err := json.Marshal(current)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`You are a helpful assistant for creating recipes.
This is the current state of the recipe: %s

- To create or change a recipe, always call the generate_recipe tool with the complete recipe.
- Keep the user's edits unless they ask to replace them.
- After using the tool, briefly say what you created or changed.`, state), nil
}

func newSharedState(llm model.LLM) (agent.Agent, error) {
	generateRecipeTool, err := functiontool.New(functiontool.Config{
		Name:        "generate_recipe",
		Description: "Create or update the recipe that the user sees.",
	}, generateRecipe)
	if err != nil {
		return nil, err
	}
	return llmagent.New(llmagent.Config{
		Name:                "recipe_agent",
		Model:               llm,
		InstructionProvider: recipeInstruction,
		Tools:               []tool.Tool{generateRecipeTool},
		Toolsets:            []tool.Toolset{aguiadk.ClientToolset()},
	})
}
