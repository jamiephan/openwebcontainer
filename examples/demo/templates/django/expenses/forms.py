from django import forms

from .models import Expense


class ExpenseForm(forms.ModelForm):
    class Meta:
        model = Expense
        fields = ['description', 'amount', 'category', 'date']
        widgets = {
            'description': forms.TextInput(attrs={'placeholder': 'Train tickets'}),
            'date': forms.DateInput(attrs={'type': 'date'}, format='%Y-%m-%d'),
        }
