from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

app = FastAPI(title="Plant shelf")


class Plant(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    water_every: int = Field(gt=0, le=60, description="Days between waterings")


plants: dict[int, Plant] = {
    1: Plant(name="Monstera", water_every=7),
    2: Plant(name="Snake plant", water_every=21),
}


@app.get("/", include_in_schema=False)
async def index():
    return FileResponse(Path(__file__).with_name("static") / "index.html")


@app.get("/plants")
async def list_plants() -> dict[int, Plant]:
    return plants


@app.post("/plants", status_code=201)
async def add_plant(plant: Plant) -> dict[int, Plant]:
    number = max(plants, default=0) + 1
    plants[number] = plant
    return {number: plant}


@app.delete("/plants/{number}", status_code=204)
async def remove_plant(number: int) -> None:
    if plants.pop(number, None) is None:
        raise HTTPException(404, "No such plant")
