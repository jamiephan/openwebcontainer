from django.test import TestCase
from django.urls import reverse

from .models import Expense


class ExpenseTests(TestCase):
    def setUp(self):
        self.url = reverse('expenses:index')

    def test_add(self):
        self.client.post(self.url, {'description': 'Tea', 'amount': '3.20', 'category': 'food', 'date': '2026-01-02'})
        self.assertContains(self.client.get(self.url), 'Tea')

    def test_negative_amounts_are_refused(self):
        count = Expense.objects.count()
        response = self.client.post(self.url, {'description': 'Tea', 'amount': '-1', 'category': 'food', 'date': '2026-01-02'})
        self.assertContains(response, 'greater than or equal to')
        self.assertEqual(Expense.objects.count(), count)
