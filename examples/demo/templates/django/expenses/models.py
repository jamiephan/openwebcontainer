from decimal import Decimal

from django.core.validators import MinValueValidator
from django.db import models
from django.utils import timezone


class Expense(models.Model):
    class Category(models.TextChoices):
        FOOD = 'food', 'Food'
        TRAVEL = 'travel', 'Travel'
        HOME = 'home', 'Home'
        FUN = 'fun', 'Fun'

    description = models.CharField(max_length=80)
    amount = models.DecimalField(max_digits=8, decimal_places=2, validators=[MinValueValidator(Decimal('0.01'))])
    category = models.CharField(max_length=10, choices=Category, default=Category.FOOD)
    date = models.DateField(default=timezone.localdate)

    class Meta:
        ordering = ['-date', '-id']

    def __str__(self):
        return self.description
