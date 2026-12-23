import json

with open('data.json') as f:
    print('python', sorted(json.load(f)['numbers']))
