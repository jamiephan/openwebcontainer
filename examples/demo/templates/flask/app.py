from flask import Flask, redirect, render_template, request, url_for

app = Flask(__name__)

tasks = [
    {"text": "Run Flask in the browser", "done": True},
    {"text": "Edit templates/index.html and reload", "done": False},
    {"text": "Add a route to app.py", "done": False},
]


@app.get("/")
def index():
    return render_template("index.html", tasks=tasks)


@app.post("/tasks")
def add():
    text = request.form["text"].strip()
    if text:
        tasks.append({"text": text, "done": False})
    return redirect(url_for("index"))


@app.post("/tasks/<int:number>/toggle")
def toggle(number):
    tasks[number]["done"] = not tasks[number]["done"]
    return redirect(url_for("index"))


@app.get("/api/tasks")
def api():
    return tasks


if __name__ == "__main__":
    app.run(debug=True)
