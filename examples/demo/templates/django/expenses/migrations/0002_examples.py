from datetime import timedelta

from django.db import migrations
from django.utils import timezone

EXAMPLES = [
    ('Night train to Vienna', '89.00', 'travel', 6),
    ('Groceries', '42.75', 'food', 4),
    ('Desk lamp', '34.90', 'home', 3),
    ('Concert', '55.00', 'fun', 1),
]


def add_examples(apps, schema_editor):
    today = timezone.localdate()
    apps.get_model('expenses', 'Expense').objects.bulk_create(
        apps.get_model('expenses', 'Expense')(description=text, amount=amount, category=category, date=today - timedelta(days=age))
        for text, amount, category, age in EXAMPLES
    )


class Migration(migrations.Migration):
    dependencies = [('expenses', '0001_initial')]
    operations = [migrations.RunPython(add_examples, migrations.RunPython.noop)]
